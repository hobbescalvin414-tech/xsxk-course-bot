import { fetchCatalog, fetchSelectedIds } from "./catalog.mjs";
import { PriorityRequestGate } from "./concurrency.mjs";
import { normalizeOptions, normalizeTargets, requiredClassTypes } from "./config.mjs";
import { CredentialManager } from "./credentials.mjs";
import {
  classifyAddResponse,
  classifyGatewayFrame,
} from "./classifier.mjs";
import { responseRequiresLogin, responseSucceeded, TransportError } from "./http-client.mjs";
import { WebSocketGateway } from "./result-hub.mjs";
import { delay, parseServerTime, ServerClock } from "./time.mjs";
import { syncWindowsTime } from "./windows-time.mjs";

const FINAL_CLOCK_START_MS = 20000;
const FINAL_CLOCK_CUTOFF_MS = 15000;

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error("Course-selection run aborted");
  error.name = "AbortError";
  return error;
}

function isAbort(error, signal) {
  return error?.name === "AbortError" || signal?.aborted;
}

function safeMessage(message, maxLength = 160) {
  if (typeof message !== "string") return "";
  return message.length > maxLength ? `${message.slice(0, maxLength)}...` : message;
}

function chooseBatch(batches, selector) {
  if (!Array.isArray(batches) || batches.length === 0) {
    throw new Error("The student profile did not contain any elective batches");
  }
  if (typeof selector === "function") {
    const matched = batches.filter(selector);
    if (matched.length === 1) return matched[0];
    throw new Error(`batchSelector matched ${matched.length} batches`);
  }
  if (typeof selector !== "string" || !selector.trim()) {
    throw new TypeError("options.batchName or options.batchSelector is required");
  }
  const wanted = selector.trim();
  const matched = batches.filter(
    (batch) => batch?.name === wanted || batch?.code === wanted,
  );
  if (matched.length !== 1) {
    throw new Error(`Could not uniquely match elective batch: ${wanted}`);
  }
  return matched[0];
}

function metadataFromCatalog(meta, candidate) {
  if (!meta) return null;
  return {
    clazzId: meta.clazzId,
    clazzType: meta.clazzType,
    courseName: meta.courseName,
    courseCode: meta.courseCode,
    teacher: meta.teacher,
    teacherTitle: meta.teacherTitle,
    capacity: meta.capacity,
    selectedCount: meta.selectedCount,
    label: candidate.name,
  };
}

export class SelectionEngine {
  #client;
  #credentials;
  #targets;
  #types;
  #options;
  #clock;
  #logger;
  #gateway = null;
  #ownsGateway = false;
  #injectedGateway = null;
  #catalog = null;
  #catalogPromise = null;
  #selection = new Set();
  #selectionFetchedAt = -Infinity;
  #selectionPromise = null;
  #lastCatalogRefreshAt = -Infinity;
  #batch = null;
  #studentId = null;
  #requestGate;
  #syncWindowsTime;

  constructor({
    client,
    credentials,
    targets,
    clock = new ServerClock(),
    syncSystemTime = syncWindowsTime,
    gateway = null,
    options = {},
    logger = () => {},
  }) {
    if (!client?.postForm || !client?.postJson) {
      throw new TypeError("A course-selection HTTP client is required");
    }
    this.#client = client;
    this.#credentials =
      credentials instanceof CredentialManager
        ? credentials
        : new CredentialManager(credentials);
    this.#targets = normalizeTargets(targets);
    this.#types = requiredClassTypes(this.#targets);
    this.#options = normalizeOptions(options);
    this.#requestGate = new PriorityRequestGate({
      maxInFlight: this.#options.maxInFlight,
    });
    this.#clock = clock;
    this.#syncWindowsTime = syncSystemTime;
    this.#logger = typeof logger === "function" ? logger : () => {};
    this.#injectedGateway = gateway;
  }

  #log(type, details = {}) {
    try {
      this.#logger({
        type,
        at: this.#clock.now(),
        ...details,
      });
    } catch {
      // Logging must never break the submission loop.
    }
  }

  async #callWithAuthRecovery(operation, { signal, forceRefresh = false } = {}) {
    if (forceRefresh) {
      await this.#credentials.get({ forceRefresh: true });
    }
    try {
      return await operation();
    } catch (error) {
      if (!isAbort(error, signal) && error?.kind === "auth_failed") {
        await this.#credentials.get({ forceRefresh: true });
        return operation();
      }
      throw error;
    }
  }

  async #readUser() {
    let refreshed = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const credential = await this.#credentials.get({
          forceRefresh: refreshed,
        });
        const bootstrapBatchId = this.#client.batchId ?? credential.batchId;
        if (!bootstrapBatchId) {
          throw new Error("Login capture did not provide a bootstrap batchId");
        }
        const response = await this.#client.postForm("/elective/seu/user", {
          batchId: bootstrapBatchId,
        });
        if (responseRequiresLogin(response)) {
          refreshed = true;
          await this.#credentials.get({ forceRefresh: true });
          continue;
        }
        if (!responseSucceeded(response)) {
          throw new Error("Student profile request was rejected");
        }
        return response.data?.student ?? null;
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        if (attempt === 4) throw error;
        await delay(Math.min(this.#options.retryMaxIntervalMs, 200 * 2 ** attempt));
      }
    }
    throw new Error("Unable to read student profile");
  }

  async #clockSample(signal, timeoutMs) {
    const request = () => this.#client.postForm("/web/now", {}, { signal, timeoutMs });
    let response = await request();
    if (responseRequiresLogin(response)) {
      await this.#credentials.get({ forceRefresh: true });
      signal?.throwIfAborted();
      response = await request();
    }
    if (!responseSucceeded(response) || response.data?.currentTime == null) {
      throw new Error("Could not synchronize with the course-selection server clock");
    }
    const { startedAt, finishedAt } = response.timing;
    const time = parseServerTime(response.data.currentTime).getTime();
    if (!Number.isFinite(time)) throw new Error("Invalid server time");
    return { time, startedAt, finishedAt, rtt: finishedAt - startedAt };
  }

  async #calibrateBeforeOpen(signal, openAt) {
    const samples = [];
    const cutoff = openAt - FINAL_CLOCK_CUTOFF_MS;
    if (this.#clock.now() < openAt - FINAL_CLOCK_START_MS) {
      await this.#clock.waitUntil(openAt - FINAL_CLOCK_START_MS, { signal });
    }
    for (let i = 0; i < 3; i++) {
      if (i > 0) {
        if (cutoff - this.#clock.now() < 350) break;
        await delay(300, signal);
      }
      const budget = Math.min(400, Math.floor(cutoff - this.#clock.now()));
      if (budget < 50) break;
      // Bound the whole sample, including credential refresh and any auth retry.
      const controller = new AbortController();
      const sampleSignal = AbortSignal.any([signal, controller.signal]);
      let timer;
      try {
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => {
            resolve(null);
            controller.abort();
          }, budget);
        });
        const sample = await Promise.race([this.#clockSample(sampleSignal, budget), timeout]);
        signal.throwIfAborted();
        if (sample && this.#clock.now() < cutoff) samples.push(sample);
      } catch (error) {
        if (signal.aborted) throw error;
      } finally {
        clearTimeout(timer);
      }
    }
    // Keep the running server clock if the final sample window was missed.
    if (!samples.length) {
      this.#log("clock_calibrated", { samples: 0, offsetMs: this.#clock.offsetMs });
      return false;
    }
    const best = samples.sort((a, b) => a.rtt - b.rtt)[0];
    this.#clock.sync(best.time, best.startedAt, best.finishedAt);
    this.#log("clock_calibrated", {
      samples: samples.length, offsetMs: this.#clock.offsetMs, roundTripMs: best.rtt,
    });
    return true;
  }

  async prepare() {
    const initial = await this.#clockSample();
    this.#clock.sync(initial.time, initial.startedAt, initial.finishedAt);

    const student = await this.#readUser();
    if (!student) throw new Error("Student profile response was empty");
    this.#studentId = String(student.XH ?? "").trim();
    if (!this.#studentId) throw new Error("Student profile did not contain a student ID");

    this.#batch = chooseBatch(
      student.electiveBatchList,
      this.#options.batchSelector ?? this.#options.batchName,
    );
    this.#client.setBatchId(this.#batch.code);

    try {
      await this.#refreshSelection({ force: true });
    } catch (error) {
      if (isAbort(error)) throw error;
      this.#log("selection_preload_failed", { reason: error?.kind ?? error?.code ?? "unknown" });
    }
    await this.#refreshCatalog({ minIntervalMs: 0 });

    this.#log("prepared", {
      batchName: this.#batch.name,
      opensAt: parseServerTime(this.#batch.beginTime).getTime(),
      closesAt: parseServerTime(this.#batch.endTime).getTime(),
      targetCount: this.#targets.length,
      clockOffsetMs: this.#clock.offsetMs,
    });
    return this.#publicContext();
  }

  #publicContext() {
    return {
      batch: {
        name: this.#batch.name,
        typeCode: this.#batch.typeCode,
        startsAt: this.#batch.beginTime,
        endsAt: this.#batch.endTime,
      },
      targetCount: this.#targets.length,
      clockOffsetMs: this.#clock.offsetMs,
    };
  }

  async auditTargets({ signal } = {}) {
    if (!this.#batch) await this.prepare();
    await this.#refreshSelection({ force: true, signal });
    await this.#refreshCatalog({
      signal,
      minIntervalMs: this.#options.keepaliveIntervalMs,
    });
    return {
      ...this.#publicContext(),
      targets: this.#targets.map((target) => ({
        id: target.id,
        name: target.name,
        priority: target.priority,
        candidates: target.candidates.map((candidate) => {
          const metadata = this.#catalog.get(
            candidate.clazzId,
            candidate.clazzType,
          );
          return {
            clazzId: candidate.clazzId,
            clazzType: candidate.clazzType,
            label: candidate.name,
            exists: Boolean(metadata),
            secretAvailable: Boolean(metadata?.secretVal),
            courseName: metadata?.courseName ?? null,
            teacher: metadata?.teacher ?? null,
            alreadySelected: this.#selection.has(candidate.clazzId),
            full: metadata?.full ?? null,
            conflict: metadata?.conflict ?? null,
          };
        }),
      })),
    };
  }

  #ensureGateway() {
    if (this.#injectedGateway) {
      this.#gateway = this.#injectedGateway;
      return;
    }
    if (!this.#gateway) {
      const base = this.#options.websocketBase.replace(/\/+$/, "");
      this.#gateway = new WebSocketGateway({
        url: `${base}/${encodeURIComponent(this.#studentId)}`,
        now: () => this.#clock.now(),
        onState: (state) => this.#log("websocket", { state }),
      });
      this.#ownsGateway = true;
    }
  }

  async #connectGateway(signal) {
    this.#ensureGateway();
    const startPromise = Promise.resolve()
      .then(() => this.#gateway.start?.())
      .then(() => true)
      .catch(() => false);
    const timeout = delay(this.#options.gatewayOpenWaitMs, signal).then(() => false);
    const opened = await Promise.race([startPromise, timeout]);
    this.#log("websocket_ready", { opened });
  }

  async #refreshCatalog({ signal, minIntervalMs } = {}) {
    if (
      this.#catalog &&
      this.#clock.now() - this.#lastCatalogRefreshAt < (minIntervalMs ?? 0)
    ) {
      return this.#catalog;
    }
    if (this.#catalogPromise) return this.#catalogPromise;

    const promise = (async () => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          const catalog = await fetchCatalog(this.#client, {
            types: this.#types,
            campus: this.#options.campus,
            signal,
          });
          this.#catalog = catalog;
          this.#lastCatalogRefreshAt = this.#clock.now();
          return catalog;
        } catch (error) {
          if (isAbort(error, signal) || error?.name === "AbortError") throw error;
          if (error?.kind === "auth_failed") {
            await this.#credentials.get({ forceRefresh: true });
          }
          if (attempt === 3) throw error;
          await delay(Math.min(this.#options.retryMaxIntervalMs, 120 * 2 ** attempt), signal);
        }
      }
      throw new Error("Unable to load the course catalog");
    })();

    this.#catalogPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.#catalogPromise === promise) this.#catalogPromise = null;
    }
  }

  async #refreshSelection({ force = false, signal, attempts = 3 } = {}) {
    const age = this.#clock.now() - this.#selectionFetchedAt;
    if (!force && age < this.#options.selectionCacheMs) return this.#selection;
    if (this.#selectionPromise) return this.#selectionPromise;

    const promise = (async () => {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          const ids = await fetchSelectedIds(this.#client, { signal });
          this.#selection = ids;
          this.#selectionFetchedAt = this.#clock.now();
          return ids;
        } catch (error) {
          if (isAbort(error, signal) || error?.name === "AbortError") throw error;
          if (error?.kind === "auth_failed") {
            await this.#credentials.get({ forceRefresh: true });
          }
          if (attempt + 1 === attempts) throw error;
          await delay(this.#options.retryIntervalMs, signal);
        }
      }
      throw new Error("Unable to read selected courses");
    })();

    this.#selectionPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.#selectionPromise === promise) this.#selectionPromise = null;
    }
  }

  async #isSelected(clazzId, { force = false, signal } = {}) {
    try {
      const selected = await this.#refreshSelection({ force, signal });
      return selected.has(String(clazzId));
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      return this.#selection.has(String(clazzId));
    }
  }

  get timeOnlyBeforeOpen() {
    if (!this.#batch) return false;
    const remaining = parseServerTime(this.#batch.beginTime).getTime() - this.#clock.now();
    return remaining > 0 && remaining <= this.#options.finalKeepaliveBeforeOpenMs;
  }

  async #keepalive(signal, final) {
    try {
      await this.#refreshSelection({ force: true, signal, attempts: 1 });
      this.#log("keepalive", { ok: true, final });
    } catch (error) {
      if (isAbort(error, signal)) throw error;
      this.#log("keepalive", {
        ok: false, final, reason: error?.kind ?? error?.code ?? "unknown",
      });
    }
  }

  async #adjustSystemClock(signal) {
    this.#clock.holdServerTime?.();
    this.#log("system_clock", { status: "syncing" });
    let status;
    try {
      status = await this.#syncWindowsTime(signal);
    } catch {
      status = "failed";
    }
    this.#log("system_clock", { status });
    return status === "ok";
  }

  async #waitBeforeOpen(openAt, signal) {
    const { keepaliveIntervalMs: interval, finalKeepaliveBeforeOpenMs: lead } = this.#options;
    const cutoff = openAt - lead;
    const start = this.#clock.now();
    let syncAt = this.#options.syncWindowsTime ? openAt - 60000 : Infinity;
    let syncResult = !this.#options.syncWindowsTime;
    if (start > syncAt) {
      syncAt = Infinity;
      this.#log("system_clock", { status: "missed" });
    }
    let finalAt = interval && lead && start <= cutoff ? cutoff : Infinity;
    let nextAt = interval ? start + interval : Infinity;
    while (true) {
      const due = Math.min(syncAt, finalAt, nextAt < cutoff ? nextAt : Infinity);
      if (due === Infinity) return syncResult;
      await this.#clock.waitUntil(due, { signal });
      const now = this.#clock.now();
      if (due === syncAt) {
        // Do not delay a simultaneous heartbeat while waiting for Windows consent.
        if (now - syncAt < 5000) syncResult = this.#adjustSystemClock(signal);
        else this.#log("system_clock", { status: "missed" });
        syncAt = Infinity;
      } else if (due === finalAt) {
        if (now < openAt && now - finalAt < 1000) await this.#keepalive(signal, true);
        finalAt = Infinity;
      } else {
        if (now < cutoff) await this.#keepalive(signal, false);
        nextAt += interval;
        if (nextAt <= this.#clock.now()) nextAt = this.#clock.now() + interval;
      }
    }
  }

  async run({ signal } = {}) {
    if (!this.#batch) await this.prepare();
    if (signal?.aborted) throw abortError(signal);

    const runController = new AbortController();
    const relayAbort = () => runController.abort(signal?.reason);
    signal?.addEventListener("abort", relayAbort, { once: true });
    const runSignal = runController.signal;
    const openAt = parseServerTime(this.#batch.beginTime).getTime();
    const closeAt = parseServerTime(this.#batch.endTime).getTime();
    const report = {
      status: "running",
      batch: {
        name: this.#batch.name,
        typeCode: this.#batch.typeCode,
        beginsAt: this.#batch.beginTime,
        endsAt: this.#batch.endTime,
      },
      targets: this.#targets.map((target) => ({
        id: target.id,
        name: target.name,
        priority: target.priority,
        status: "waiting",
        clazzId: null,
        clazzType: null,
        courseName: null,
        teacher: null,
        label: null,
        attempts: 0,
        switches: 0,
        confirmation: null,
        reason: null,
        selectionConfirmed: false,
      })),
    };
    const runtimeById = new Map(report.targets.map((item) => [item.id, item]));

    if (this.#clock.now() > closeAt) {
      for (const item of report.targets) item.status = "expired";
      report.status = "incomplete";
      signal?.removeEventListener("abort", relayAbort);
      return report;
    }

    let fatalError = null;
    let pendingRunners = [];
    try {
      await this.#connectGateway(runSignal).catch((error) => {
        if (isAbort(error, runSignal)) throw error;
        this.#log("gateway_connect_failed");
      });

      const systemReady = await this.#waitBeforeOpen(openAt, runSignal);
      const recalibrated = await this.#calibrateBeforeOpen(runSignal, openAt);
      let dispatchBase = Math.max(openAt, this.#clock.now());
      const pendingTargets = [];
      for (let index = 0; index < this.#targets.length; index += 1) {
        const target = this.#targets[index];
        const runtime = runtimeById.get(target.id);
        const selectedCandidate = target.candidates.find((candidate) =>
          this.#selection.has(candidate.clazzId),
        );
        if (selectedCandidate) {
          const meta = this.#catalog?.get(
            selectedCandidate.clazzId,
            selectedCandidate.clazzType,
          );
          Object.assign(runtime, metadataFromCatalog(meta, selectedCandidate), {
            status: "already_selected",
            confirmation: "selection",
            selectionConfirmed: true,
          });
          runtime.clazzId = selectedCandidate.clazzId;
          runtime.clazzType = selectedCandidate.clazzType;
          this.#log("target_selected", {
            targetId: target.id,
            clazzId: selectedCandidate.clazzId,
            label: runtime.label,
            teacher: runtime.teacher,
            confirmation: "selection",
            alreadySelected: true,
          });
          continue;
        }
        pendingTargets.push({ target, runtime });
      }

      // The clock already includes the offset. Local T - lead is server T + k - lead.
      const probeEnd = Math.min(closeAt, openAt + this.#clock.offsetMs - this.#options.firstCourseLeadMs);
      const clockReady = systemReady && (recalibrated || !this.#options.syncWindowsTime);
      if (clockReady && this.#options.firstCourseIntervalMs > 0 && probeEnd > dispatchBase &&
          pendingTargets.length > 1 && pendingTargets[0].target === this.#targets[0]) {
        const first = pendingTargets.shift();
        const queued = Promise.withResolvers();
        const probe = {
          end: probeEnd,
          next: dispatchBase,
          onQueued: () => {
            // A final frame can follow the acknowledgement before the scheduler resumes.
            probe.end = probe.next = this.#clock.now();
            queued.resolve();
          },
        };
        await this.#clock.waitUntil(dispatchBase, { signal: runSignal });
        this.#log("first_course_start", {
          targetId: first.target.id, windowMs: Math.max(0, probeEnd - this.#clock.now()),
        });
        const unsubscribe = this.#gateway.inbox.onQueued?.((frame) => {
          if (frame.clazzId === probe.clazzId) probe.onQueued();
        });
        const runner = this.#runTarget({
          ...first, dispatchAt: dispatchBase, closeAt, signal: runSignal, probe,
        });
        pendingRunners.push(runner);
        const timer = new AbortController();
        let reason;
        try {
          const deadline = this.#clock.waitUntil(probeEnd, {
            signal: AbortSignal.any([runSignal, timer.signal]), spinWindowMs: 0,
          }).then(() => "deadline");
          // Admission opens the remaining schedule. Only the original runner
          // can confirm enrollment, and it keeps waiting for the final result.
          reason = await Promise.race([
            queued.promise.then(() => "queued"),
            runner.then(() => first.runtime.status === "selected" ? "selected" : deadline),
            deadline,
          ]);
        } finally {
          unsubscribe?.();
          timer.abort();
        }
        dispatchBase = this.#clock.now();
        probe.end = probe.next = dispatchBase;
        this.#log("first_course_release", { reason, selected: first.runtime.status === "selected" });
      }

      for (let index = 0; index < pendingTargets.length; index += 1) {
        const { target, runtime } = pendingTargets[index];
        const wave =
          index < this.#options.initialBurstSize
            ? 0
            : Math.ceil(
                (index - this.#options.initialBurstSize + 1) /
                  this.#options.initialBurstSize,
              );
        const dispatchAt =
          dispatchBase + wave * this.#options.launchIntervalMs;
        pendingRunners.push(
          this.#runTarget({
            target,
            runtime,
            dispatchAt,
            closeAt,
            signal: runSignal,
          }),
        );
      }

      const outcomes = await Promise.all(
        pendingRunners.map((runner) =>
          runner.then(
            () => ({ status: "fulfilled" }),
            (reason) => {
              runController.abort(reason);
              return { status: "rejected", reason };
            },
          ),
        ),
      );
      fatalError = outcomes.find((item) => item.status === "rejected")?.reason ?? null;

      if (!runSignal.aborted) {
        try {
          await this.#refreshSelection({ force: true, signal: runSignal });
        } catch {
          // WebSocket confirmations remain valid if the final query is unavailable.
        }
        for (const runtime of report.targets) {
          runtime.selectionConfirmed =
            runtime.clazzId != null && this.#selection.has(runtime.clazzId);
        }
      }
    } catch (error) {
      if (!isAbort(error, runSignal) || signal?.aborted) {
        if (!signal?.aborted) fatalError = error;
      }
    } finally {
      signal?.removeEventListener("abort", relayAbort);
      if (this.#ownsGateway) this.#gateway?.stop?.();
    }

    if (fatalError) {
      for (const runtime of report.targets) {
        if (!["selected", "already_selected"].includes(runtime.status)) {
          runtime.status = "aborted";
        }
      }
      throw fatalError;
    }

    const complete = report.targets.every((item) =>
      ["selected", "already_selected"].includes(item.status),
    );
    report.status = signal?.aborted ? "aborted" : complete ? "completed" : "incomplete";
    this.#log("finished", {
      status: report.status,
      selected: report.targets.filter((item) => ["selected", "already_selected"].includes(item.status)).length,
      total: report.targets.length,
    });
    return report;
  }

  async #runTarget({ target, runtime, dispatchAt, closeAt, signal, probe }) {
    try {
      await this.#clock.waitUntil(dispatchAt, { signal });
      let cycle = 0;
      while (!signal?.aborted && this.#clock.now() <= closeAt) {
        runtime.status = "active";
        for (let index = 0; index < target.candidates.length; index += 1) {
          if (signal?.aborted) throw abortError(signal);
          if (this.#clock.now() > closeAt) {
            runtime.status = "expired";
            return;
          }
          const candidate = target.candidates[index];
          runtime.clazzId = candidate.clazzId;
          runtime.clazzType = candidate.clazzType;
          const outcome = await this.#runCandidate({
            target,
            candidate,
            runtime,
            closeAt,
            signal,
            probe,
          });
          if (outcome.kind === "selected") {
            runtime.status = "selected";
            runtime.confirmation = outcome.confirmation;
            runtime.reason = null;
            this.#log("target_selected", {
              targetId: target.id,
              clazzId: candidate.clazzId,
              label: runtime.label,
              teacher: runtime.teacher,
              confirmation: runtime.confirmation,
            });
            return;
          }
          if (outcome.kind === "session_ended") {
            runtime.status = "expired";
            runtime.reason = outcome.reason;
            return;
          }
          runtime.switches += 1;
          runtime.reason = outcome.reason ?? "candidate_unavailable";
          this.#log("candidate_switch", {
            targetId: target.id,
            failedClazzId: candidate.clazzId,
            nextClazzId: target.candidates[index + 1]?.clazzId ?? null,
            reason: runtime.reason,
          });
        }

        cycle += 1;
        runtime.status = "recycling";
        this.#log("queue_recycle", { targetId: target.id, cycle });
        await delay(this.#options.exhaustedCycleDelayMs, signal);
        try {
          await this.#refreshSelection({ force: true, signal });
          await this.#refreshCatalog({ signal, minIntervalMs: this.#options.catalogRefreshMinMs });
        } catch (error) {
          if (isAbort(error, signal)) throw error;
        }
      }
      runtime.status = "expired";
    } catch (error) {
      if (!isAbort(error, signal)) throw error;
      runtime.status = "aborted";
      runtime.reason = "aborted";
    }
  }

  async #runCandidate({ target, candidate, runtime, closeAt, signal, probe }) {
    let confirmed = false;
    let retryStreak = 0;
    let unknownFailures = 0;
    let pendingSince;

    while (!signal?.aborted && this.#clock.now() <= closeAt) {
      runtime.clazzId = candidate.clazzId;
      runtime.clazzType = candidate.clazzType;

      let metadata =
        this.#catalog?.get(candidate.clazzId, candidate.clazzType) ?? null;
      if (!metadata) {
        await this.#refreshCatalog({ signal, minIntervalMs: 0 }).catch(() => null);
        metadata =
          this.#catalog?.get(candidate.clazzId, candidate.clazzType) ?? null;
      }
      if (!metadata) {
        return { kind: "candidate_unavailable", reason: "clazz_missing" };
      }
      if (!metadata.secretVal) {
        return { kind: "candidate_unavailable", reason: "secret_missing" };
      }
      if (metadata.hasTest && !candidate.extraFields.testClazzId) {
        return { kind: "candidate_unavailable", reason: "test_class_required" };
      }

      Object.assign(runtime, metadataFromCatalog(metadata, candidate));
      if (runtime.attempts > 0 && pendingSince === undefined &&
          !(probe && this.#clock.now() < probe.end) &&
          await this.#isSelected(candidate.clazzId, { force: false, signal })) {
        return { kind: "selected", confirmation: "selection" };
      }

      const fields = {
        ...candidate.extraFields,
        clazzType: candidate.clazzType,
        clazzId: candidate.clazzId,
        secretVal: metadata.secretVal,
      };
      if (confirmed) fields.isConfirm = "1";

      let submittedAt = pendingSince;
      pendingSince = undefined;
      let action;
      try {
        if (probe && this.#clock.now() < probe.next) {
          await this.#clock.waitUntil(probe.next, { signal });
        }
        let turn = this.#requestGate.acquire(target.priority, signal);
        for (;;) {
          const releaseRequest = await turn;
          try {
            if (signal?.aborted) throw abortError(signal);
            if (this.#clock.now() > closeAt) {
              return { kind: "session_ended", reason: "batch_closed" };
            }
            if (this.#selection.has(candidate.clazzId)) {
              return { kind: "selected", confirmation: "selection" };
            }
            // A reply to any timed-out attempt can arrive while the retry is queued.
            if (submittedAt !== undefined &&
                this.#gateway.inbox.peek?.(candidate.clazzId, submittedAt)) {
              action = { kind: "queued" };
              break;
            }
            submittedAt ??= this.#clock.now();
            if (probe && this.#clock.now() < probe.end) {
              probe.clazzId = candidate.clazzId;
              probe.next = this.#clock.now() + this.#options.firstCourseIntervalMs;
            }
            runtime.attempts += 1;
            const response = await this.#client.postForm(
              "/elective/clazz/add",
              fields,
              { signal, timeoutMs: this.#options.submitTimeoutMs },
            );
            // The HTTP client timestamps dispatch after preparing credentials and headers.
            if (probe && this.#clock.now() < probe.end && Number.isFinite(response?.timing?.startedAt)) {
              const sentAt = response.timing.startedAt + this.#clock.offsetMs;
              probe.next = Math.max(probe.next, sentAt + this.#options.firstCourseIntervalMs);
            }
            action = classifyAddResponse(response);
            if (this.#gateway.inbox.peek?.(candidate.clazzId, submittedAt)?.kind === "success") {
              return { kind: "selected", confirmation: "websocket" };
            }
            if (probe && action.kind === "queued") probe.onQueued();
            break;
          } catch (error) {
            if (isAbort(error, signal) || !(error instanceof TransportError) ||
                error.code !== "ETIMEDOUT") throw error;
            this.#log("submit_result", {
              targetId: target.id,
              clazzId: candidate.clazzId,
              attempt: runtime.attempts,
              kind: "timeout_requeued",
              reason: error.code,
            });
            // releaseRequest drains synchronously. Register the retry before handing off.
            turn = this.#requestGate.acquire(target.priority, signal);
          } finally {
            releaseRequest();
          }
          // Share one background check across timeouts without delaying the next turn.
          if (!this.#selectionPromise &&
              this.#clock.now() - this.#selectionFetchedAt >= this.#options.statusPollMs) {
            void this.#refreshSelection({ signal }).catch(() => {});
          }
        }
        this.#log("submit_result", {
          targetId: target.id,
          clazzId: candidate.clazzId,
          attempt: runtime.attempts,
          kind: action.kind,
          reason: action.reason ?? safeMessage(action.message),
        });
        if (action.kind === "auth_failed") {
          await this.#credentials.get({ forceRefresh: true });
        }
      } catch (error) {
        if (isAbort(error, signal) || error?.name === "AbortError") throw error;
        action = {
          kind: error instanceof TransportError ? "ambiguous_transport" : "retry",
          reason: error instanceof TransportError ? error.code : "transport",
        };
        this.#log("submit_result", {
          targetId: target.id,
          clazzId: candidate.clazzId,
          attempt: runtime.attempts,
          kind: action.kind,
          reason: action.reason,
        });
      }

      if (
        action.kind === "queued" ||
        action.kind === "ambiguous_transport"
      ) {
        retryStreak = 0;
        const outcome = await this.#waitForOutcome({
          clazzId: candidate.clazzId,
          submittedAt,
          closeAt,
          signal,
        });
        if (outcome.kind === "selected") {
          return { kind: "selected", confirmation: "selection" };
        }
        if (outcome.kind === "success") {
          return { kind: "selected", confirmation: "websocket" };
        }
        if (outcome.kind === "session_ended") {
          return { kind: "session_ended", reason: "session_ended" };
        }
        if (outcome.kind === "retry_failure") {
          this.#log("queue_retry", {
            targetId: target.id,
            clazzId: candidate.clazzId,
            reason: safeMessage(outcome.message) || "transient",
          });
          if (outcome.reason === "not_open") {
            await this.#waitAfterNotOpen(probe, signal);
          } else {
            await delay(this.#retryDelay(true), signal);
          }
          continue;
        }
        if (outcome.kind === "failure") {
          if (await this.#isSelected(candidate.clazzId, { force: true, signal })) {
            return { kind: "selected", confirmation: "selection" };
          }
          return {
            kind: "candidate_failed",
            reason: safeMessage(outcome.message) || `websocket_${outcome.code ?? "failed"}`,
          };
        }
        if (outcome.kind === "ambiguous") {
          if (await this.#isSelected(candidate.clazzId, { force: true, signal })) {
            return { kind: "selected", confirmation: "selection" };
          }
          unknownFailures += 1;
          if (unknownFailures >= this.#options.unknownRetryLimit) {
            return { kind: "candidate_failed", reason: "ambiguous_result_limit" };
          }
          await delay(this.#retryDelay(true), signal);
          continue;
        }
        if (outcome.kind === "timeout") {
          pendingSince = submittedAt;
          this.#log("queue_timeout_retry", {
            targetId: target.id,
            clazzId: candidate.clazzId,
            reason: action.reason ?? "queue_timeout",
          });
          continue;
        }
      }

      if (action.kind === "confirm") {
        if (!confirmed) {
          confirmed = true;
          this.#log("confirm_once", {
            targetId: target.id,
            clazzId: candidate.clazzId,
          });
          continue;
        }
        retryStreak += 1;
        await delay(this.#retryDelay(false, retryStreak), signal);
        continue;
      }

      if (action.kind === "auth_failed") {
        this.#log("auth_retry", { targetId: target.id });
        await delay(this.#options.authRetryMs, signal);
        continue;
      }

      if (action.kind === "verify_selection") {
        if (await this.#isSelected(candidate.clazzId, { force: true, signal })) {
          return { kind: "selected", confirmation: "selection" };
        }
        unknownFailures += 1;
        if (unknownFailures >= this.#options.unknownRetryLimit) {
          return { kind: "candidate_failed", reason: "selection_check_limit" };
        }
        await delay(this.#retryDelay(false, unknownFailures), signal);
        continue;
      }

      if (action.kind === "candidate_failed") {
        if (await this.#isSelected(candidate.clazzId, { force: true, signal })) {
          return { kind: "selected", confirmation: "selection" };
        }
        return {
          kind: "candidate_failed",
          reason: safeMessage(action.message) || "rejected",
        };
      }

      if (action.kind === "session_ended") {
        return { kind: "session_ended", reason: "session_ended" };
      }

      if (action.kind === "unknown_business") {
        unknownFailures += 1;
        if (unknownFailures >= this.#options.unknownRetryLimit) {
          return { kind: "candidate_failed", reason: "unknown_business_limit" };
        }
        retryStreak += 1;
        await delay(this.#retryDelay(false, retryStreak), signal);
        continue;
      }

      retryStreak += 1;
      if (action.reason === "not_open") {
        await this.#waitAfterNotOpen(probe, signal);
      } else {
        await delay(this.#retryDelay(action.reason === "rate_limited", retryStreak), signal);
      }
    }

    return { kind: "session_ended", reason: "batch_closed" };
  }

  async #waitAfterNotOpen(probe, signal) {
    const now = this.#clock.now();
    // During the probe, the dispatch loop already enforces probe.next.
    if (probe && now < probe.end) return;
    await this.#clock.waitUntil(now + this.#options.notOpenRetryMs, { signal, spinWindowMs: 0 });
  }

  #retryDelay(rateLimited = false, streak = 1) {
    if (rateLimited) {
      return Math.max(this.#options.retryIntervalMs, this.#options.retryMaxIntervalMs);
    }
    return Math.min(
      this.#options.retryMaxIntervalMs,
      this.#options.retryIntervalMs * 2 ** Math.max(0, streak - 1),
    );
  }

  async #waitForOutcome({ clazzId, submittedAt, closeAt, signal }) {
    const deadline = this.#clock.now() + this.#options.queueWaitMs;
    while (!signal?.aborted) {
      const now = this.#clock.now();
      const cached = this.#gateway.inbox.peek?.(clazzId, submittedAt);
      if (cached) return cached;
      if (this.#selection.has(clazzId)) return { kind: "selected" };
      if (now >= closeAt) return { kind: "session_ended" };
      const remaining = deadline - now;
      if (remaining <= 0) return { kind: "timeout" };
      const waitMs = Math.min(Math.max(1, this.#options.statusPollMs), remaining, closeAt - now);
      const result = await this.#gateway.inbox.waitFor(clazzId, {
        after: submittedAt,
        timeoutMs: waitMs,
        signal,
      });
      if (result) return result;

      // A slow list query must not extend the result deadline. Retries check
      // the shared cache and late frames again when they receive a slot.
      if (!this.#selectionPromise) void this.#refreshSelection({ signal }).catch(() => {});
    }
    throw abortError(signal);
  }
}

export function inspectGatewayFrame(frame) {
  return classifyGatewayFrame(frame);
}
