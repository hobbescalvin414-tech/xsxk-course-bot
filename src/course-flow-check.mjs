import { createHash } from "node:crypto";
import { courseAvailability } from "./course-operations.mjs";
import { responseSucceeded, TransportError } from "./http-client.mjs";

export const TEST_COURSE = Object.freeze({
  clazzType: "TJKC",
  courseCode: "B0801181",
  clazzId: "202620273B080118101",
  testClazzId: "01S01202620273B080118101",
  name: "信息通信网络概论",
  teacher: "周波",
});

export const SIGNAL_TEST_COURSE = Object.freeze({
  clazzType: "TJKC",
  courseCode: "B0801191",
  clazzId: "202620273B080119101",
  testClazzId: null,
  name: "信号与系统",
  teacher: "柴琳",
});

const modes = new Set(["handoff", "watch", "hybrid"]);
const minimumMutationGapMs = 3000;
const observationIntervalMs = 3000;
const confirmationTimeoutMs = 15000;
const interTestPauseMs = 10000;

function fingerprint(data, excludeCourse = null) {
  const ids = [...data.keys()].filter(id => !excludeCourse ||
    (id !== excludeCourse.clazzId && id !== excludeCourse.testClazzId)).sort();
  return createHash("sha256").update(JSON.stringify(ids)).digest("hex");
}

function targetSelected(selected, course) {
  const theory = selected.get(course.clazzId);
  if (!theory) return false;
  if (!course.testClazzId) return !theory.testTeachingClassId;
  return selected.has(course.testClazzId) && theory.testTeachingClassId === course.testClazzId;
}

function targetAbsent(selected, course) {
  return !selected.has(course.clazzId) && (!course.testClazzId || !selected.has(course.testClazzId));
}

function beijing(milliseconds) {
  return new Date(milliseconds + 8 * 3600000).toISOString().slice(0, 23).replace("T", " ") + " +08:00";
}

// Restricted to the two pre-agreed teaching classes and the original linked lab.
// It cannot accept arbitrary course IDs or start a burst.
export class RestrictedCourseFlowCheck {
  #target;
  #lookup;
  #client;
  #clock;
  #emit;
  #original;
  #others;
  #lastMutationAt = -Infinity;
  #running = false;

  constructor({ lookup, client, emit = () => {}, target = TEST_COURSE }) {
    if (target !== TEST_COURSE && target !== SIGNAL_TEST_COURSE) throw new Error("无效的受控测试教学班");
    this.#target = target;
    this.#lookup = lookup;
    this.#client = client;
    this.#clock = lookup.clock;
    this.#emit = emit;
  }

  #log(mode, event, details = {}) {
    this.#emit({ mode, event, time: beijing(this.#clock.now()), ...details });
  }

  async #selected() {
    const state = await this.#lookup.selected();
    if (this.#others && fingerprint(state, this.#target) !== this.#others) {
      throw new Error("检测到非测试教学班发生变化，停止测试");
    }
    return state;
  }

  async #pair() {
    const target = this.#target;
    const theory = await this.#lookup.findTarget(target);
    if (!theory || theory.clazzId !== target.clazzId ||
        theory.courseCode !== target.courseCode || theory.clazzType !== target.clazzType ||
        theory.courseName !== target.name || theory.teacher !== target.teacher ||
        Boolean(theory.hasTest) !== Boolean(target.testClazzId) || !theory.secretVal) throw new Error("指定理论教学班核对失败");
    if (!target.testClazzId) return { theory, lab: null };
    const lab = (await this.#lookup.labs(target)).find(
      item => item.clazzId === target.testClazzId && item.courseCode === target.courseCode,
    );
    if (!lab) throw new Error("指定实验子班核对失败");
    return { theory, lab };
  }

  #safeCapacity(pair) {
    return [pair.theory, ...(pair.lab ? [pair.lab] : [])].every(item =>
      Number.isFinite(item.capacity) && Number.isFinite(item.selectedCount) &&
      item.selectedCount >= 0 && item.capacity - item.selectedCount >= 2 &&
      !item.full && !item.conflict && !item.restricted && !item.unavailable);
  }

  async #waitUntil(at) {
    await this.#clock.waitUntil(at, { spinWindowMs: 0 });
  }

  async #waitForState(expected, mode) {
    const deadline = this.#clock.now() + confirmationTimeoutMs;
    let state;
    do {
      try {
        state = await this.#selected();
        if (expected(state)) return state;
      } catch (error) {
        if (!(error instanceof TransportError)) throw error;
        this.#log(mode, "confirmation_query_failed", { code: error.code });
      }
      if (this.#clock.now() >= deadline) break;
      await this.#waitUntil(Math.min(deadline, this.#clock.now() + observationIntervalMs));
    } while (this.#clock.now() <= deadline);
    this.#log(mode, "confirmation_timeout");
    throw new Error("服务器结果尚未确认，请在官方页面核对");
  }

  async #mutate(kind, mode, pair, { scheduledAt = null } = {}) {
    const at = Math.max(this.#clock.now(), this.#lastMutationAt + minimumMutationGapMs, scheduledAt ?? -Infinity);
    await this.#waitUntil(at);
    const course = pair.theory;
    const target = this.#target;
    if (course.clazzId !== target.clazzId || course.courseCode !== target.courseCode ||
        (pair.lab?.clazzId ?? null) !== target.testClazzId || !course.secretVal) {
      throw new Error("拒绝非指定教学班操作");
    }
    const fields = {
      clazzType: target.clazzType,
      clazzId: target.clazzId,
      secretVal: course.secretVal,
    };
    if (kind === "add") {
      if (target.testClazzId) fields.testClazzId = target.testClazzId;
      fields.needBook = course.hasBook ? "0" : "";
    }
    this.#lastMutationAt = this.#clock.now();
    this.#log(mode, kind + "_sent", {
      clazzId: target.clazzId, testClazzId: kind === "add" ? target.testClazzId : null,
      scheduledAt: scheduledAt == null ? null : beijing(scheduledAt),
      deviationMs: scheduledAt == null ? null : this.#lastMutationAt - scheduledAt,
    });
    const response = await this.#client.postForm(
      kind === "drop" ? "/elective/clazz/del" : "/elective/clazz/add", fields,
    );
    const accepted = response.ok !== false && responseSucceeded(response);
    this.#log(mode, kind + "_response", {
      accepted, code: response.code, message: response.msg,
      roundTripMs: response.timing.finishedAt - response.timing.startedAt,
    });
    if (!accepted) throw new Error("指定操作未被服务器接受，代码 " + response.code);
  }

  async #submitAndConfirm(kind, mode, pair, options = {}) {
    try {
      await this.#mutate(kind, mode, pair, options);
    } catch (error) {
      // A timed-out or non-success submission may still change enrollment.
      // Only the selected list can settle the result; never resend blindly.
      this.#log(mode, kind + "_result_uncertain", { error: error.message });
    }
    await this.#waitUntil(this.#clock.now() + 500);
    if (kind === "drop") {
      await this.#waitForState(state => targetAbsent(state, this.#target), mode);
    } else {
      await this.#verifyRestored(mode);
    }
  }

  async #observe(mode, trigger) {
    const pair = await this.#pair();
    const theory = courseAvailability(pair.theory);
    const lab = pair.lab ? courseAvailability(pair.lab, { lab: true }) : null;
    this.#log(mode, "observed", { trigger, theory, lab,
      theoryRemaining: pair.theory.capacity - pair.theory.selectedCount,
      labRemaining: pair.lab ? pair.lab.capacity - pair.lab.selectedCount : null });
    return theory === "available" && (lab === null || lab === "available") && this.#safeCapacity(pair) ? pair : null;
  }

  async #awaitAvailable(mode, receiveAt) {
    const deadline = this.#clock.now() + confirmationTimeoutMs;
    let scanAt = mode === "handoff" ? receiveAt : this.#clock.now() + observationIntervalMs + (mode === "hybrid" ? 500 : 0);
    let probeAt = mode === "hybrid" ? this.#clock.now() + observationIntervalMs : Infinity;
    this.#log(mode, "receiver_started", {
      scanAt: beijing(scanAt), probeAt: Number.isFinite(probeAt) ? beijing(probeAt) : null,
    });
    while (this.#clock.now() < deadline) {
      const next = Math.min(scanAt, probeAt);
      if (next > deadline) break;
      await this.#waitUntil(next);
      const trigger = probeAt < scanAt ? "periodic_probe" : "capacity_scan";
      if (trigger === "periodic_probe") probeAt += observationIntervalMs;
      else scanAt += observationIntervalMs;
      const pair = await this.#observe(mode, trigger);
      if (pair) {
        this.#log(mode, "scheduler_released", { trigger,
          pendingProbeCancelled: mode === "hybrid" && trigger === "capacity_scan",
          pendingScanCancelled: mode === "hybrid" && trigger === "periodic_probe" });
        return { pair, trigger };
      }
    }
    throw new Error("指定教学班未发现充足余量，受控测试结束");
  }

  async #verifyRestored(mode) {
    const state = await this.#waitForState(state => targetSelected(state, this.#target), mode);
    if (fingerprint(state) !== this.#original) throw new Error("恢复后的已选集合与测试前不一致");
    this.#log(mode, "restored", { theory: true, lab: this.#target.testClazzId ? true : null, otherClassesUnchanged: true,
      selectedTeachingClasses: state.size });
    return state;
  }

  async #run(mode) {
    const before = await this.#selected();
    if (!targetSelected(before, this.#target) || fingerprint(before) !== this.#original) {
      throw new Error("指定教学班未处于原始已选状态，停止测试");
    }
    let pair = await this.#pair();
    if (!this.#safeCapacity(pair)) throw new Error("理论班或实验班余量不足，未进行退选");
    this.#log(mode, "preflight", {
      theoryRemaining: pair.theory.capacity - pair.theory.selectedCount,
      labRemaining: pair.lab ? pair.lab.capacity - pair.lab.selectedCount : null,
    });
    let dropAt = this.#clock.now();
    let receiveAt = null;
    if (mode === "handoff") {
      const calibration = await this.#lookup.calibrate();
      dropAt = Math.ceil((this.#clock.now() + 5000) / 1000) * 1000;
      receiveAt = dropAt + 8000;
      this.#log(mode, "scheduled", { offsetMs: calibration.offsetMs,
        dropAt: beijing(dropAt), receiveAt: beijing(receiveAt) });
      // Recheck the original enrollment and capacity shortly before a scheduled drop.
      await this.#waitUntil(dropAt - 1000);
      const latest = await this.#selected();
      if (!targetSelected(latest, this.#target) || fingerprint(latest) !== this.#original) {
        throw new Error("约定退选前的已选状态发生变化");
      }
      pair = await this.#pair();
      if (!this.#safeCapacity(pair)) throw new Error("约定退选前余量不足，未进行退选");
    }

    let dropDispatched = false;
    let addDispatched = false;
    try {
      dropDispatched = true;
      await this.#submitAndConfirm("drop", mode, pair, { scheduledAt: mode === "handoff" ? dropAt : null });
      this.#log(mode, "released", { theory: true, lab: this.#target.testClazzId ? true : null });
      const available = await this.#awaitAvailable(mode, receiveAt);
      addDispatched = true;
      await this.#submitAndConfirm("add", mode, available.pair, {
        scheduledAt: mode === "handoff" ? receiveAt : null,
      });
      return { mode, trigger: available.trigger, restored: true };
    } catch (error) {
      // If no add has been sent and the exact pair is confirmed absent,
      // restore the original pair once. An uncertain add is never repeated.
      if (dropDispatched && !addDispatched) {
        try {
          const current = await this.#selected();
          if (targetAbsent(current, this.#target)) {
            const recovery = await this.#pair();
            if (courseAvailability(recovery.theory) === "available" &&
                (!recovery.lab || courseAvailability(recovery.lab, { lab: true }) === "available") &&
                this.#safeCapacity(recovery)) {
              this.#log(mode, "recovery_started");
              await this.#submitAndConfirm("add", mode, recovery);
            }
          }
        } catch (recoveryError) {
          this.#log(mode, "recovery_requires_review", { error: recoveryError.message });
        }
      }
      throw error;
    }
  }

  async run(requested = ["handoff", "watch", "hybrid"]) {
    if (!Array.isArray(requested) || !requested.length ||
        new Set(requested).size !== requested.length || requested.some(mode => !modes.has(mode))) {
      throw new Error("无效的受控测试模式");
    }
    if (this.#running) throw new Error("受控测试任务正在运行");
    this.#running = true;
    try {
      const batch = await this.#lookup.connect();
      if (batch.canSelect !== true) throw new Error("当前轮次未明确开放，停止真实测试");
      const initial = await this.#lookup.selected();
      if (!targetSelected(initial, this.#target)) throw new Error("请确认指定理论班及有要求的实验班均为原始已选状态");
      this.#original = fingerprint(initial);
      this.#others = fingerprint(initial, this.#target);
      const result = [];
      for (const mode of requested) {
        if (result.length) await this.#waitUntil(this.#clock.now() + interTestPauseMs);
        result.push(await this.#run(mode));
      }
      return result;
    } finally {
      this.#running = false;
    }
  }
}
