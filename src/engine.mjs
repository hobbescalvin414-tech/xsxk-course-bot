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

  constructor({
    client,
    credentials,
    targets,
    clock = new ServerClock(),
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

  async #syncClock(signal) {
    let response = await this.#client.postForm("/web/now", {}, { signal });
    if (responseRequiresLogin(response)) {
      await this.#credentials.get({ forceRefresh: true });
      response = await this.#client.postForm("/web/now", {}, { signal });
    }
    if (!responseSucceeded(response) || response.data?.currentTime == null) {
      throw new Error("Could not synchronize with the course-selection server clock");
    }
    this.#clock.sync(
      response.data.currentTime,
      response.timing.startedAt,
      response.timing.finishedAt,
    );
  }

  async prepare() {
    await this.#syncClock();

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

  async #refreshSelection({ force = false, signal } = {}) {
    const age = this.#clock.now() - this.#selectionFetchedAt;
    if (!force && age < this.#options.selectionCacheMs) return this.#selection;
    if (this.#selectionPromise) return this.#selectionPromise;

    const promise = (async () => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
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
          if (attempt === 2) throw error;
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

  async #waitWithKeepalive(targetTime, signal) {
    const interval = this.#options.keepaliveIntervalMs;
    if (interval === 0) {
      await this.#clock.waitUntil(targetTime, { signal });
      return;
    }

    while (this.#clock.now() < targetTime) {
      const wakeAt = Math.min(targetTime, this.#clock.now() + interval);
      await this.#clock.waitUntil(wakeAt, { signal });
      if (this.#clock.now() >= targetTime) return;

      try {
        await this.#refreshSelection({ force: true, signal });
        this.#log("keepalive", { ok: true });
      } catch (error) {
        if (isAbort(error, signal)) throw error;
        this.#log("keepalive", {
          ok: false,
          reason: error?.kind ?? error?.code ?? "unknown",
        });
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

      const refreshAt = openAt - this.#options.refreshBeforeOpenMs;
      try {
        if (this.#clock.now() < refreshAt) {
          await this.#waitWithKeepalive(refreshAt, runSignal);
        }
        if (this.#clock.now() <= closeAt) {
          await this.#syncClock(runSignal);
          await this.#refreshSelection({ force: true, signal: runSignal });
          await this.#refreshCatalog({ signal: runSignal, minIntervalMs: 0 });
        }
      } catch (error) {
        if (isAbort(error, runSignal)) throw error;
        this.#log("preopen_refresh_failed", {
          reason: error?.kind ?? error?.code ?? "unknown",
        });
      }

      const dispatchBase = Math.max(openAt, this.#clock.now());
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
            openAt,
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

  async #runTarget({ target, runtime, dispatchAt, closeAt, signal }) {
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

  async #runCandidate({ target, candidate, runtime, closeAt, signal }) {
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
      if (pendingSince === undefined &&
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
            runtime.attempts += 1;
            const response = await this.#client.postForm(
              "/elective/clazz/add",
              fields,
              { signal, timeoutMs: this.#options.submitTimeoutMs },
            );
            action = classifyAddResponse(response);
            if (this.#gateway.inbox.peek?.(candidate.clazzId, submittedAt)?.kind === "success") {
              return { kind: "selected", confirmation: "websocket" };
            }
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
          await delay(outcome.reason === "not_open"
            ? this.#options.notOpenRetryMs : this.#retryDelay(true), signal);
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
        await delay(this.#options.notOpenRetryMs, signal);
      } else {
        await delay(this.#retryDelay(action.reason === "rate_limited", retryStreak), signal);
      }
    }

    return { kind: "session_ended", reason: "batch_closed" };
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
