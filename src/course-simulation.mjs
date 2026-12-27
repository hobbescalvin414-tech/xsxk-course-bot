import { ServerClock } from "./time.mjs";

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
function integer(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(name + "无效");
  return value;
}
function signedInteger(value, name) {
  if (!Number.isSafeInteger(value)) throw new Error(name + "无效");
  return value;
}
function requestLimit(value) {
  integer(value, "虚拟发送次数上限", 1);
  if (value > 30000) throw new Error("虚拟发送次数上限过大");
  return value;
}

export function formatBeijingTime(milliseconds) {
  return new Date(milliseconds + BEIJING_OFFSET_MS).toISOString().slice(0, 23)
    .replace("T", " ") + " +08:00";
}

export function parseAgreedBeijingTime(value) {
  if (typeof value !== "string") throw new Error("请输入约定的北京时间");
  let normalized = value.trim().replace("T", " ").replace(/\s*\+08:00$/, "");
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(normalized)) normalized += ":00";
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(normalized)) {
    throw new Error("约定时间需要完整日期和北京时间（精确到秒）");
  }
  const time = Date.parse(normalized.replace(" ", "T") + "+08:00");
  if (!Number.isFinite(time) || formatBeijingTime(time).slice(0, 19) !== normalized) {
    throw new Error("约定的北京时间无效");
  }
  return time;
}

// A virtual server clock; no I/O, browser access or school API client.
function calibrateVirtualClock(skew, rtt, asymmetry, epoch = 0) {
  signedInteger(skew, "客户端时差");
  integer(rtt, "往返延迟");
  signedInteger(asymmetry, "单向延迟差");
  if (Math.abs(asymmetry) > rtt) throw new Error("单向延迟差超过往返延迟");
  const clock = new ServerClock({ localNow: () => epoch + skew });
  const samples = [rtt + 8, rtt + 4, rtt].map((roundTripMs, index) => {
    const start = epoch + index * 100;
    return {
      startedAt: start + skew,
      finishedAt: start + skew + roundTripMs,
      serverTime: start + Math.floor((roundTripMs + asymmetry) / 2),
      roundTripMs,
    };
  });
  const best = samples.reduce((left, right) => right.roundTripMs < left.roundTripMs ? right : left);
  const result = clock.sync(best.serverTime, best.startedAt, best.finishedAt);
  return { ...result, samples: samples.length, originalSkewMs: skew, residualMs: skew + result.offsetMs };
}

function virtualCourse(index, releaseAfterMs, transientFailures, labReleaseAfterMs = null) {
  const id = "SIM-" + String(index + 1).padStart(2, "0");
  return {
    id, releaseAfterMs,
    status: "waiting", occupied: true, senderSelected: true,
    receiverSelected: false, competingSelected: false, burstActive: false,
    lab: labReleaseAfterMs === null ? null : {
      id: id + "-LAB", occupied: true, senderSelected: true, receiverSelected: false,
      competingSelected: false, releaseAfterMs: labReleaseAfterMs,
      releaseAt: null, selectedAt: null,
    },
    scanCount: 0, attempts: 0, probes: 0, burstAttempts: 0, outstanding: 0,
    transientFailures, selectedAt: null, releaseAt: null, lastAvailability: null,
    firstSentAt: null, lastSentAt: null, stopSendingReason: null, stopSendingAt: null,
  };
}

function unavailableReason(course) {
  if (course.occupied) return course.lab?.occupied ? "both_full" : "theory_full";
  return course.lab?.occupied ? "lab_full" : null;
}


function createTimeline({ epoch = null, agreedAt = null, maxEvents = 1000 } = {}) {
  let now = 0;
  let sequence = 0;
  let eventCount = 0;
  let queue = [];
  const events = [];
  const compare = (left, right) => left.at - right.at ||
    left.priority - right.priority || left.sequence - right.sequence;

  function enqueue(item) {
    let index = queue.length;
    queue.push(item);
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (compare(queue[parent], item) <= 0) break;
      queue[index] = queue[parent];
      index = parent;
    }
    queue[index] = item;
  }

  function dequeue() {
    const first = queue[0];
    const last = queue.pop();
    if (!queue.length) return first;
    let index = 0;
    while (index * 2 + 1 < queue.length) {
      const left = index * 2 + 1;
      const right = left + 1;
      const child = right < queue.length && compare(queue[right], queue[left]) < 0 ? right : left;
      if (compare(last, queue[child]) <= 0) break;
      queue[index] = queue[child];
      index = child;
    }
    queue[index] = last;
    return first;
  }

  return {
    get now() { return now; },
    get eventCount() { return eventCount; },
    get events() { return events.slice(); },
    log(type, event, course = null, details = {}) {
      eventCount += 1;
      events.push({ at: now, type, event,
        ...(epoch !== null ? { serverTime: formatBeijingTime(epoch + now),
          relativeToAgreedMs: epoch + now - agreedAt } : {}),
        ...(course ? { courseId: course.id } : {}), ...details });
      if (events.length > maxEvents) events.shift();
    },
    schedule(at, priority, kind, action) {
      enqueue({ at: Math.max(now, at), priority, kind, action, sequence: sequence++ });
    },
    retainResponses() {
      queue = queue.filter(item => item.kind === "response").sort(compare);
    },
    advanceTo(end, shouldContinue = () => true) {
      integer(end, "虚拟时间");
      if (end < now) throw new Error("虚拟时间不能倒退");
      while (queue.length && shouldContinue()) {
        if (queue[0].at > end) break;
        const item = dequeue();
        now = item.at;
        item.action();
      }
      now = end;
    },
  };
}

function release(course, timeline, message) {
  course.occupied = false;
  course.senderSelected = false;
  course.releaseAt = timeline.now;
  timeline.log("released", message, course);
}

function releaseLab(course, timeline, message) {
  if (!course.lab) return;
  course.lab.occupied = false;
  course.lab.senderSelected = false;
  course.lab.releaseAt = timeline.now;
  timeline.log("lab_released", message, course, { testClazzId: course.lab.id });
}

function scheduleCompetitor(timeline, course, at, seat = "theory") {
  if (at === null || at < 0) return;
  if (!["theory", "lab"].includes(seat)) throw new Error("虚拟竞争目标无效");
  const target = seat === "lab" ? course.lab : course;
  if (!target) throw new Error("指定的虚拟教学班没有实验子班");
  timeline.schedule(at, 1, "external", () => {
    if (target.occupied) {
      timeline.log("competition_missed", "虚拟第三方未发现空位", course, { seat });
      return;
    }
    target.occupied = true;
    target.competingSelected = true;
    timeline.log("competition", seat === "lab" ? "虚拟第三方占用实验班空位" : "虚拟第三方占用理论班空位", course, { seat });
  });
}


function stopSending(course, timeline, reason, message) {
  if (course.stopSendingReason !== null) return;
  course.stopSendingReason = reason;
  course.stopSendingAt = timeline.now;
  course.burstActive = false;
  timeline.log("sending_stopped", message, course, { reason });
}

// A paired virtual request reserves neither seat until both are available.
// The virtual result records each attempt and the selected lab identity.
function sendVirtualRequest(course, timeline, selectionQueueMs, source, onOutcome) {
  course.attempts += 1;
  if (source === "probe") course.probes += 1;
  if (source === "burst") course.burstAttempts += 1;
  course.firstSentAt ??= timeline.now;
  course.lastSentAt = timeline.now;
  const request = { attempt: course.attempts, source,
    ...(course.lab ? { testClazzId: course.lab.id } : {}) };
  timeline.log("request_sent", course.lab ? "虚拟请求同时携带理论班和实验班编号" : "虚拟接课端发送请求", course, request);
  if (course.transientFailures > 0) {
    course.transientFailures -= 1;
    timeline.log("transient", "虚拟请求临时失败", course, request);
    onOutcome("transient");
    return;
  }
  course.outstanding += 1;
  timeline.log("queued", "虚拟请求进入队列，等待最终反馈", course, request);
  timeline.schedule(timeline.now + selectionQueueMs, 0, "response", () => {
    course.outstanding -= 1;
    if (course.receiverSelected) {
      timeline.log("already_selected", "虚拟服务器返回已选状态，未重复占用座位", course, request);
      onOutcome("already_selected");
      return;
    }
    const reason = unavailableReason(course);
    if (reason) {
      timeline.log("rejected", reason === "lab_full" ? "虚拟选课反馈失败：实验班无余量" :
        reason === "both_full" ? "虚拟选课反馈失败：理论班和实验班无余量" :
          "虚拟选课反馈失败：理论班座位不可用", course, { ...request, reason });
      onOutcome("rejected");
      return;
    }
    course.occupied = true;
    course.receiverSelected = true;
    course.status = "selected";
    course.selectedAt = timeline.now;
    if (course.lab) {
      course.lab.occupied = true;
      course.lab.receiverSelected = true;
      course.lab.selectedAt = timeline.now;
    }
    timeline.log("confirmed", course.lab ? "虚拟已选记录同时确认理论班和实验班" :
      "虚拟服务器及已选记录确认选课成功", course, request);
    onOutcome("selected");
  });
}

function publicResult(course, epoch = null) {
  const { transientFailures, occupied, lab, lastAvailability, ...safe } = course;
  const labResult = lab === null ? null : {
    id: lab.id, available: !lab.occupied, senderSelected: lab.senderSelected,
    receiverSelected: lab.receiverSelected, competingSelected: lab.competingSelected,
    releaseAfterMs: lab.releaseAfterMs, releaseAt: lab.releaseAt, selectedAt: lab.selectedAt,
    ...(epoch !== null ? {
      releaseServerTime: lab.releaseAt === null ? null : formatBeijingTime(epoch + lab.releaseAt),
      selectedServerTime: lab.selectedAt === null ? null : formatBeijingTime(epoch + lab.selectedAt),
    } : {}),
  };
  return { ...safe, available: unavailableReason(course) === null,
    theoryAvailable: !occupied, lab: labResult,
    ...(epoch !== null ? {
      releaseServerTime: course.releaseAt === null ? null : formatBeijingTime(epoch + course.releaseAt),
      selectedServerTime: course.selectedAt === null ? null : formatBeijingTime(epoch + course.selectedAt),
    } : {}) };
}


export function simulateCourseTimeline({
  mode = "handoff", handoffAt, intervalMs = 100,
  senderClockSkewMs = 0, receiverClockSkewMs = 0, roundTripMs = 40,
  clockAsymmetryMs = 0, dropQueueMs = 0, selectionQueueMs = 0,
  transientFailures = 0, competitionOffsetMs = null, competitionSeat = "theory", includeLab = false,
  windowBeforeMs = 1000, windowAfterMs = 3000, maxRequests = 20,
}) {
  if (mode !== "handoff") throw new Error("持续监控请使用 createWatchSimulation");
  integer(intervalMs, "虚拟发送间隔", 1);
  integer(roundTripMs, "往返延迟");
  integer(dropQueueMs, "退选队列延迟");
  integer(selectionQueueMs, "选课队列延迟");
  integer(transientFailures, "模拟临时失败次数");
  integer(windowBeforeMs, "提前窗口");
  integer(windowAfterMs, "延后窗口");
  requestLimit(maxRequests);
  if (competitionOffsetMs !== null) signedInteger(competitionOffsetMs, "虚拟竞争相对时刻");
  const agreedAt = parseAgreedBeijingTime(handoffAt);
  const anchor = windowBeforeMs + 1000 + roundTripMs;
  const epoch = agreedAt - anchor;
  const sender = calibrateVirtualClock(senderClockSkewMs, roundTripMs, clockAsymmetryMs, epoch);
  const receiver = calibrateVirtualClock(receiverClockSkewMs, roundTripMs, clockAsymmetryMs, epoch);
  const dropAt = anchor - sender.residualMs;
  const firstSendAt = anchor - windowBeforeMs - receiver.residualMs;
  const lastSendAt = anchor + windowAfterMs - receiver.residualMs;
  const horizon = Math.max(lastSendAt + selectionQueueMs, dropAt + dropQueueMs);
  if (horizon > 3600000) throw new Error("单次交接模拟窗口过大");
  if (typeof includeLab !== "boolean") throw new Error("实验班设置无效");
  const course = virtualCourse(0, anchor, transientFailures, includeLab ? anchor : null);
  const timeline = createTimeline({ epoch, agreedAt });
  timeline.log("started", "虚拟选课环境已启动");
  timeline.log("clock", "出课端服务器校时完成", null, sender);
  timeline.log("clock", "接课端服务器校时完成", null, receiver);

  function send() {
    if (course.receiverSelected || course.stopSendingReason !== null) return;
    sendVirtualRequest(course, timeline, selectionQueueMs, "handoff", outcome => {
      if (outcome === "selected") {
        stopSending(course, timeline, "success_feedback", "收到成功反馈，停止继续发送");
      }
    });
    if (course.attempts >= maxRequests) {
      stopSending(course, timeline, "max_requests", "达到虚拟发送次数上限");
    } else if (timeline.now + intervalMs <= lastSendAt) {
      timeline.schedule(timeline.now + intervalMs, 2, "send", send);
    } else {
      timeline.schedule(lastSendAt, 3, "stop", () =>
        stopSending(course, timeline, "window_end", "虚拟发送窗口结束"));
    }
  }

  timeline.schedule(dropAt, 0, "release", () => {
    timeline.log("drop_queued", "出课端到达约定时间，虚拟退选请求进入队列", course,
      { agreedAt: formatBeijingTime(agreedAt) });
    timeline.schedule(timeline.now + dropQueueMs, 0, "release", () => {
      release(course, timeline, "虚拟退选完成，理论班座位释放");
      releaseLab(course, timeline, "虚拟理论班退选，实验班同步释放");
    });
  });
  timeline.schedule(firstSendAt, 2, "send", send);
  if (competitionOffsetMs !== null) scheduleCompetitor(timeline, course, anchor + competitionOffsetMs, competitionSeat);
  timeline.advanceTo(horizon, () => !course.receiverSelected || course.outstanding > 0);
  if (!course.receiverSelected) {
    course.status = course.outstanding > 0 ? "unconfirmed" : "expired";
    timeline.log("deadline", course.status === "unconfirmed"
      ? "模拟结束，队列尚未确认" : "模拟结束，未获得座位", course);
  }
  return {
    mode, status: course.status, selectedAt: course.selectedAt,
    agreedTime: formatBeijingTime(agreedAt), simulationStartTime: formatBeijingTime(epoch),
    sendWindow: { from: formatBeijingTime(agreedAt - windowBeforeMs),
      to: formatBeijingTime(agreedAt + windowAfterMs), maxRequests, intervalMs },
    clock: { sender, receiver },
    results: [publicResult(course, epoch)], events: timeline.events,
  };
}

export function createWatchSimulation({
  mode = "watch", releaseAfterMs = 2500, releaseTimes = [], labReleaseTimes = [],
  scanIntervalMs = 1500, sendIntervalMs = 100, probeIntervalMs = 3000, maxRequests = 20,
  receiverClockSkewMs = 0, roundTripMs = 40, clockAsymmetryMs = 0,
  selectionQueueMs = 500, transientFailures = 0, competitionAtMs = null, competitionSeat = "theory",
} = {}) {
  if (!["watch", "hybrid"].includes(mode)) throw new Error("持续监控类型无效");
  integer(scanIntervalMs, "虚拟检查间隔", 1);
  integer(sendIntervalMs, "虚拟发送间隔", 1);
  integer(probeIntervalMs, "虚拟周期试选间隔", 1);
  requestLimit(maxRequests);
  integer(selectionQueueMs, "虚拟确认延迟");
  integer(transientFailures, "临时错误次数");
  if (competitionAtMs !== null) integer(competitionAtMs, "虚拟竞争时刻");
  if (!Array.isArray(releaseTimes) || releaseTimes.length > 20) throw new Error("虚拟目标数量无效");
  const times = releaseTimes.length ? releaseTimes : [releaseAfterMs];
  if (!Array.isArray(labReleaseTimes) || (labReleaseTimes.length && labReleaseTimes.length !== times.length)) {
    throw new Error("实验班释放时刻必须与虚拟目标逐项对应");
  }
  const courses = times.map((time, index) => {
    const labTime = labReleaseTimes[index] ?? null;
    return virtualCourse(index, integer(time, "虚拟释放时刻"), transientFailures,
      labTime === null ? null : integer(labTime, "实验班虚拟释放时刻"));
  });
  const receiver = calibrateVirtualClock(receiverClockSkewMs, roundTripMs, clockAsymmetryMs);
  const timeline = createTimeline();
  let running = true;
  let stoppedAt = null;
  timeline.log("started", "持续虚拟监控已启动");
  timeline.log("clock", "虚拟客户端服务器校时完成", null, receiver);

  const canSend = course => running && !course.receiverSelected && course.attempts < maxRequests;
  function handleOutcome(course, outcome) {
    if (outcome === "selected") {
      stopSending(course, timeline, "success_feedback", "收到虚拟成功反馈，停止该目标发送");
    } else if (!running && !course.receiverSelected && course.outstanding === 0) {
      course.status = "stopped";
    }
  }
  function send(course, source) {
    if (!canSend(course)) return;
    sendVirtualRequest(course, timeline, selectionQueueMs, source, outcome => handleOutcome(course, outcome));
    if (course.attempts >= maxRequests) {
      stopSending(course, timeline, "max_requests", "该目标达到虚拟次数上限，保留监测状态");
      if (!course.receiverSelected) course.status = "limit_reached";
    }
  }
  function burst(course) {
    if (!canSend(course) || !course.burstActive) return;
    send(course, "burst");
    if (canSend(course) && course.burstActive) {
      timeline.schedule(timeline.now + sendIntervalMs, 2, "send", () => burst(course));
    }
  }
  function scan(course) {
    if (!running || course.receiverSelected) return;
    course.scanCount += 1;
    const blocked = unavailableReason(course);
    if (!blocked && canSend(course) && !course.burstActive) {
      course.burstActive = true;
      course.status = "burst";
      timeline.log("available", course.lab ? "虚拟理论班与实验班均有余量，启动配对发送" : "虚拟监测发现余量，启动虚拟连续发送", course);
      burst(course);
    } else if (blocked && blocked !== course.lastAvailability) {
      timeline.log("waiting", blocked === "lab_full" ? "虚拟实验班无余量，继续监测" :
        blocked === "both_full" ? "虚拟理论班和实验班已满，继续监测" : "虚拟理论班已满，继续监测", course, { reason: blocked });
    }
    course.lastAvailability = blocked;
    if (!course.receiverSelected) {
      timeline.schedule(timeline.now + scanIntervalMs, 1, "scan", () => scan(course));
    }
  }
  function probe(course) {
    if (!canSend(course) || course.burstActive) return;
    send(course, "probe");
    if (canSend(course) && !course.burstActive) {
      timeline.schedule(timeline.now + probeIntervalMs, 3, "probe", () => probe(course));
    }
  }

  for (const course of courses) {
    timeline.schedule(course.releaseAfterMs, 0, "external", () =>
      release(course, timeline, "虚拟理论班出现空位"));
    if (course.lab) timeline.schedule(course.lab.releaseAfterMs, 0, "external", () =>
      releaseLab(course, timeline, "虚拟实验班出现空位"));
    timeline.schedule(0, 1, "scan", () => scan(course));
    if (mode === "hybrid") timeline.schedule(0, 3, "probe", () => probe(course));
  }
  if (competitionAtMs !== null) scheduleCompetitor(timeline, courses[0], competitionAtMs, competitionSeat);

  function snapshot() {
    const results = courses.map(course => publicResult(course));
    return {
      mode, status: running ? "running" : results.some(course => course.outstanding > 0) ? "stopping" : "stopped",
      elapsedMs: timeline.now, stoppedAt, clock: { sender: null, receiver },
      scanIntervalMs, sendIntervalMs, probeIntervalMs: mode === "hybrid" ? probeIntervalMs : null,
      maxRequests, allSelected: results.every(course => course.receiverSelected),
      results, events: timeline.events, eventCount: timeline.eventCount,
    };
  }
  return {
    advanceTo(milliseconds) {
      timeline.advanceTo(milliseconds);
      return snapshot();
    },
    stop() {
      if (!running) return snapshot();
      running = false;
      stoppedAt = timeline.now;
      timeline.log("monitor_stopped", "手动停止虚拟监控与发送");
      timeline.retainResponses();
      for (const course of courses) {
        if (course.receiverSelected) continue;
        stopSending(course, timeline, "manual_stop", "手动停止该目标虚拟发送");
        course.status = course.outstanding > 0 ? "awaiting_confirmation" : "stopped";
      }
      return snapshot();
    },
    snapshot,
  };
}
