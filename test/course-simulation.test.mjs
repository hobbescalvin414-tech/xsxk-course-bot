import test from "node:test";
import assert from "node:assert/strict";
import { createWatchSimulation, parseAgreedBeijingTime, simulateCourseTimeline } from "../src/course-simulation.mjs";

const agreedAt = "2026-12-27T13:00:00";

test("Beijing agreed time is an absolute timestamp independent of local timezone", () => {
  assert.equal(parseAgreedBeijingTime(agreedAt), Date.parse("2026-12-27T05:00:00Z"));
  assert.equal(parseAgreedBeijingTime("2026-12-27 13:00:00 +08:00"), Date.parse("2026-12-27T05:00:00Z"));
  assert.throws(() => parseAgreedBeijingTime("2026-02-30 13:00:00"));
  assert.throws(() => parseAgreedBeijingTime("2026-12-27T13:00:00Z"));
});

test("absolute-time virtual handoff sends blindly within the window and stops on success feedback", () => {
  const result = simulateCourseTimeline({
    mode: "handoff", handoffAt: agreedAt, intervalMs: 500,
    windowBeforeMs: 1000, windowAfterMs: 3000, maxRequests: 20,
    senderClockSkewMs: 1200, receiverClockSkewMs: -800,
    roundTripMs: 40, dropQueueMs: 200, selectionQueueMs: 500,
  });
  assert.equal(result.clock.sender.offsetMs, -1200);
  assert.equal(result.clock.receiver.offsetMs, 800);
  assert.equal(result.agreedTime, "2026-12-27 13:00:00.000 +08:00");
  assert.equal(result.events.find(event => event.type === "drop_queued").relativeToAgreedMs, 0);
  assert.equal(result.results[0].releaseServerTime, "2026-12-27 13:00:00.200 +08:00");
  assert.equal(result.status, "selected");
  assert.equal(result.results[0].selectedServerTime, "2026-12-27 13:00:00.500 +08:00");
  assert.equal(result.results[0].receiverSelected, true);
  assert.equal(result.results[0].senderSelected, false);
  assert.equal(result.results[0].scanCount, 0);
  assert.equal(result.results[0].attempts, 3);
  assert.equal(result.results[0].stopSendingReason, "success_feedback");
  assert.deepEqual(result.events.filter(event => event.type === "request_sent")
    .map(event => event.relativeToAgreedMs), [-1000, -500, 0]);
});

test("asymmetric virtual network leaves a measurable calibration residual", () => {
  const result = simulateCourseTimeline({
    mode: "handoff", handoffAt: agreedAt, intervalMs: 1000,
    senderClockSkewMs: 1000, receiverClockSkewMs: -500,
    roundTripMs: 40, clockAsymmetryMs: 20,
  });
  assert.equal(result.clock.sender.residualMs, 10);
  assert.equal(result.clock.receiver.residualMs, 10);
  assert.equal(result.events.find(event => event.type === "drop_queued").relativeToAgreedMs, -10);
});

test("the maximum request count can stop sending before the virtual seat releases", () => {
  const result = simulateCourseTimeline({
    mode: "handoff", handoffAt: agreedAt, intervalMs: 200,
    windowBeforeMs: 1000, windowAfterMs: 3000, maxRequests: 2,
    dropQueueMs: 200, selectionQueueMs: 0,
  });
  assert.equal(result.status, "expired");
  assert.equal(result.results[0].attempts, 2);
  assert.equal(result.results[0].stopSendingReason, "max_requests");
  assert.deepEqual(result.events.filter(event => event.type === "request_sent")
    .map(event => event.relativeToAgreedMs), [-1000, -800]);
});

test("the sending window ends even when the virtual request limit has not been reached", () => {
  const result = simulateCourseTimeline({
    mode: "handoff", handoffAt: agreedAt, intervalMs: 100,
    windowBeforeMs: 100, windowAfterMs: 100, maxRequests: 20,
    dropQueueMs: 1000,
  });
  assert.equal(result.status, "expired");
  assert.equal(result.results[0].attempts, 3);
  assert.equal(result.results[0].stopSendingReason, "window_end");
  assert.deepEqual(result.events.filter(event => event.type === "request_sent")
    .map(event => event.relativeToAgreedMs), [-100, 0, 100]);
});

test("feedback after sending reaches its limit can still confirm the virtual enrollment", () => {
  const result = simulateCourseTimeline({
    mode: "handoff", handoffAt: agreedAt, intervalMs: 100,
    windowBeforeMs: 0, windowAfterMs: 1000, maxRequests: 1, selectionQueueMs: 500,
  });
  assert.equal(result.status, "selected");
  assert.equal(result.results[0].attempts, 1);
  assert.equal(result.results[0].stopSendingReason, "max_requests");
  assert.equal(result.results[0].selectedServerTime, "2026-12-27 13:00:00.500 +08:00");
});

test("outstanding virtual requests do not allocate the same seat twice after confirmation", () => {
  const result = simulateCourseTimeline({
    mode: "handoff", handoffAt: agreedAt, intervalMs: 100,
    windowBeforeMs: 0, windowAfterMs: 1000, maxRequests: 10, selectionQueueMs: 500,
  });
  assert.equal(result.status, "selected");
  assert.equal(result.results[0].attempts, 5);
  assert.equal(result.results[0].outstanding, 0);
  assert.equal(result.events.filter(event => event.type === "confirmed").length, 1);
  assert.equal(result.events.filter(event => event.type === "already_selected").length, 4);
  assert.equal(result.results[0].stopSendingReason, "success_feedback");
});

test("virtual handoff defaults to adjustable 100 ms sending interval", () => {
  const result = simulateCourseTimeline({
    mode: "handoff", handoffAt: agreedAt, windowBeforeMs: 200,
    windowAfterMs: 200, maxRequests: 3, dropQueueMs: 1000,
  });
  assert.equal(result.sendWindow.intervalMs, 100);
  assert.equal(result.results[0].attempts, 3);
  assert.deepEqual(result.events.filter(event => event.type === "request_sent")
    .map(event => event.relativeToAgreedMs), [-200, -100, 0]);
});

test("continuous virtual monitoring starts a burst after detecting an opening", () => {
  const monitor = createWatchSimulation({
    releaseAfterMs: 1000, scanIntervalMs: 1500, sendIntervalMs: 100,
    maxRequests: 20, selectionQueueMs: 500,
  });
  const result = monitor.advanceTo(2600);
  assert.equal(result.status, "running");
  assert.equal(result.allSelected, true);
  assert.equal(result.results[0].selectedAt, 2000);
  assert.equal(result.results[0].attempts, 5);
  assert.equal(result.results[0].burstAttempts, 5);
  assert.equal(result.results[0].stopSendingReason, "success_feedback");
  assert.deepEqual(result.events.filter(event => event.type === "request_sent")
    .map(event => event.at), [1500, 1600, 1700, 1800, 1900]);
});

test("continuous monitoring handles independent virtual targets", () => {
  const monitor = createWatchSimulation({
    releaseTimes: [1000, 2500, 5000], scanIntervalMs: 1000, sendIntervalMs: 100,
    maxRequests: 20, selectionQueueMs: 250,
  });
  const result = monitor.advanceTo(6000);
  assert.equal(result.status, "running");
  assert.equal(result.allSelected, true);
  assert.deepEqual(result.results.map(course => course.selectedAt), [1250, 3250, 5250]);
  assert.deepEqual(result.results.map(course => course.attempts), [3, 3, 3]);
});

test("temporary virtual rejection is counted and the burst continues", () => {
  const monitor = createWatchSimulation({
    releaseAfterMs: 0, scanIntervalMs: 1000, sendIntervalMs: 100,
    transientFailures: 2, selectionQueueMs: 50, maxRequests: 20,
  });
  const result = monitor.advanceTo(1000);
  assert.equal(result.results[0].selectedAt, 250);
  assert.equal(result.results[0].attempts, 3);
  assert.equal(result.events.filter(event => event.type === "transient").length, 2);
});

test("monitor burst sends during simulated queue processing and stops at feedback", () => {
  const monitor = createWatchSimulation({
    releaseAfterMs: 0, scanIntervalMs: 100, sendIntervalMs: 100,
    selectionQueueMs: 1000, maxRequests: 20,
  });
  const result = monitor.advanceTo(2000);
  assert.equal(result.results[0].selectedAt, 1000);
  assert.equal(result.results[0].attempts, 10);
  assert.equal(result.results[0].outstanding, 0);
  assert.equal(result.events.filter(event => event.type === "confirmed").length, 1);
});

test("request cap stops sending for one target while monitor remains active", () => {
  const monitor = createWatchSimulation({
    releaseTimes: [0, 1000], scanIntervalMs: 100, sendIntervalMs: 100,
    selectionQueueMs: 500, maxRequests: 3, competitionAtMs: 50,
  });
  const earlier = monitor.advanceTo(800);
  assert.equal(earlier.results[0].competingSelected, true);
  assert.equal(earlier.results[0].attempts, 3);
  assert.equal(earlier.results[0].status, "limit_reached");
  const later = monitor.advanceTo(2000);
  assert.equal(later.status, "running");
  assert.equal(later.results[0].attempts, 3);
  assert.ok(later.results[0].scanCount > earlier.results[0].scanCount);
  assert.equal(later.results[1].receiverSelected, true);
});

test("hybrid virtual monitoring switches from periodic probes to burst in a gap", () => {
  const monitor = createWatchSimulation({
    mode: "hybrid", releaseAfterMs: 2500, scanIntervalMs: 500,
    sendIntervalMs: 100, probeIntervalMs: 1000, selectionQueueMs: 200, maxRequests: 20,
  });
  const result = monitor.advanceTo(4000);
  const requests = result.events.filter(event => event.type === "request_sent");
  assert.deepEqual(requests.filter(event => event.source === "probe").map(event => event.at), [0, 1000, 2000]);
  assert.deepEqual(requests.filter(event => event.source === "burst").map(event => event.at),
    [2500, 2600]);
  assert.equal(result.results[0].selectedAt, 2700);
  assert.equal(result.results[0].probes, 3);
  assert.equal(result.results[0].burstAttempts, 2);
});

test("hybrid periodic probe can confirm a virtual seat before the next scan", () => {
  const monitor = createWatchSimulation({
    mode: "hybrid", releaseAfterMs: 1000, scanIntervalMs: 2000,
    sendIntervalMs: 100, probeIntervalMs: 1000, selectionQueueMs: 100, maxRequests: 20,
  });
  const result = monitor.advanceTo(2500);
  assert.equal(result.results[0].selectedAt, 1100);
  assert.equal(result.results[0].probes, 2);
  assert.equal(result.results[0].burstAttempts, 0);
});

test("hybrid shares one per-target maximum across periodic and burst requests", () => {
  const monitor = createWatchSimulation({
    mode: "hybrid", releaseAfterMs: 5000, scanIntervalMs: 500,
    sendIntervalMs: 100, probeIntervalMs: 1000, selectionQueueMs: 100, maxRequests: 3,
  });
  const result = monitor.advanceTo(6000);
  assert.equal(result.status, "running");
  assert.equal(result.results[0].attempts, 3);
  assert.equal(result.results[0].probes, 3);
  assert.equal(result.results[0].burstAttempts, 0);
  assert.equal(result.results[0].status, "limit_reached");
});

test("manual stop cancels future scans and sends, while pending responses can finish", () => {
  const monitor = createWatchSimulation({
    releaseAfterMs: 0, scanIntervalMs: 100, sendIntervalMs: 100,
    selectionQueueMs: 500, maxRequests: 20,
  });
  const before = monitor.advanceTo(200);
  assert.equal(before.results[0].attempts, 3);
  const stopped = monitor.stop();
  assert.equal(stopped.status, "stopping");
  const after = monitor.advanceTo(1000);
  assert.equal(after.status, "stopped");
  assert.equal(after.results[0].attempts, 3);
  assert.equal(after.results[0].receiverSelected, true);
  assert.equal(after.results[0].scanCount, before.results[0].scanCount);
});

test("continuous monitor has no automatic duration limit", () => {
  const monitor = createWatchSimulation({
    releaseAfterMs: 50000, scanIntervalMs: 1500, sendIntervalMs: 100,
    selectionQueueMs: 500, maxRequests: 20,
  });
  const earlier = monitor.advanceTo(40000);
  assert.equal(earlier.status, "running");
  assert.equal(earlier.results[0].attempts, 0);
  const later = monitor.advanceTo(60000);
  assert.equal(later.status, "running");
  assert.equal(later.allSelected, true);
  assert.equal(monitor.stop().status, "stopped");
});

test("invalid timing and request caps are rejected", () => {
  assert.throws(() => createWatchSimulation({ scanIntervalMs: 0 }));
  assert.throws(() => createWatchSimulation({ sendIntervalMs: 0 }));
  assert.throws(() => createWatchSimulation({ mode: "hybrid", probeIntervalMs: 0 }));
  assert.throws(() => createWatchSimulation({ maxRequests: 0 }));
  assert.throws(() => simulateCourseTimeline({
    mode: "handoff", handoffAt: agreedAt, maxRequests: 0,
  }));
});


test("handoff pairs theory and lab in every virtual request and releases both together", () => {
  const result = simulateCourseTimeline({
    mode: "handoff", handoffAt: agreedAt, intervalMs: 100,
    includeLab: true, windowBeforeMs: 500, windowAfterMs: 2000, maxRequests: 30,
    dropQueueMs: 200, selectionQueueMs: 500,
  });
  const course = result.results[0];
  assert.equal(result.status, "selected");
  assert.equal(course.receiverSelected, true);
  assert.equal(course.lab.receiverSelected, true);
  assert.equal(course.lab.senderSelected, false);
  assert.equal(course.releaseAt, course.lab.releaseAt);
  assert.equal(course.selectedAt, course.lab.selectedAt);
  assert.equal(course.releaseServerTime, course.lab.releaseServerTime);
  assert.equal(course.selectedServerTime, course.lab.selectedServerTime);
  assert.equal(result.events.filter(event => event.type === "lab_released").length, 1);
  assert.ok(result.events.filter(event => event.type === "request_sent")
    .every(event => event.testClazzId === course.lab.id));
  assert.equal(result.events.find(event => event.type === "confirmed").testClazzId, course.lab.id);
});

test("watch waits for the paired lab when the theory class becomes available first", () => {
  const monitor = createWatchSimulation({
    mode: "watch", releaseAfterMs: 0, labReleaseTimes: [1000],
    scanIntervalMs: 100, sendIntervalMs: 100, selectionQueueMs: 500, maxRequests: 20,
  });
  const before = monitor.advanceTo(900);
  assert.equal(before.results[0].theoryAvailable, true);
  assert.equal(before.results[0].lab.available, false);
  assert.equal(before.results[0].attempts, 0);
  assert.equal(before.results[0].receiverSelected, false);
  const result = monitor.advanceTo(2500);
  const course = result.results[0];
  assert.equal(course.firstSentAt, 1000);
  assert.equal(course.selectedAt, 1500);
  assert.equal(course.lab.selectedAt, 1500);
  assert.equal(result.allSelected, true);
  assert.ok(result.events.filter(event => event.type === "request_sent")
    .every(event => event.testClazzId === course.lab.id));
});

test("hybrid probes cannot reserve theory alone and burst starts once both seats are free", () => {
  const monitor = createWatchSimulation({
    mode: "hybrid", releaseAfterMs: 0, labReleaseTimes: [2500],
    scanIntervalMs: 500, probeIntervalMs: 1000, sendIntervalMs: 100,
    selectionQueueMs: 200, maxRequests: 20,
  });
  const before = monitor.advanceTo(2200);
  assert.equal(before.results[0].receiverSelected, false);
  assert.equal(before.results[0].theoryAvailable, true);
  assert.equal(before.results[0].lab.available, false);
  assert.ok(before.events.filter(event => event.type === "rejected")
    .every(event => event.reason === "lab_full"));
  const result = monitor.advanceTo(4000);
  assert.equal(result.allSelected, true);
  assert.equal(result.results[0].selectedAt, 2700);
  assert.equal(result.results[0].lab.selectedAt, 2700);
  assert.deepEqual(result.events.filter(event => event.type === "request_sent" && event.source === "burst")
    .map(event => event.at), [2500, 2600]);
});

test("virtual lab competition cannot leave a partial theory enrollment", () => {
  const result = simulateCourseTimeline({
    mode: "handoff", handoffAt: agreedAt, includeLab: true,
    windowBeforeMs: 0, windowAfterMs: 1000, maxRequests: 5,
    intervalMs: 100, selectionQueueMs: 200,
    competitionOffsetMs: 50, competitionSeat: "lab",
  });
  const course = result.results[0];
  assert.equal(result.status, "expired");
  assert.equal(course.receiverSelected, false);
  assert.equal(course.theoryAvailable, true);
  assert.equal(course.lab.receiverSelected, false);
  assert.equal(course.lab.competingSelected, true);
  assert.equal(course.selectedAt, null);
  assert.equal(course.lab.selectedAt, null);
  assert.ok(result.events.some(event => event.type === "rejected" && event.reason === "lab_full"));
});

test("mixed ordinary and lab targets keep separate enrollment state and request caps", () => {
  const monitor = createWatchSimulation({
    mode: "watch", releaseTimes: [1000, 1500], labReleaseTimes: [null, 2500],
    scanIntervalMs: 500, sendIntervalMs: 100, selectionQueueMs: 100, maxRequests: 5,
  });
  const result = monitor.advanceTo(3000);
  const [ordinary, paired] = result.results;
  assert.equal(ordinary.lab, null);
  assert.equal(ordinary.selectedAt, 1100);
  assert.equal(paired.selectedAt, 2600);
  assert.equal(paired.lab.selectedAt, 2600);
  assert.equal(result.allSelected, true);
  assert.ok(result.events.filter(event => event.type === "request_sent" && event.courseId === ordinary.id)
    .every(event => event.testClazzId === undefined));
  assert.ok(result.events.filter(event => event.type === "request_sent" && event.courseId === paired.id)
    .every(event => event.testClazzId === paired.lab.id));
});

test("manual stop while a paired request is pending preserves atomic confirmation", () => {
  const monitor = createWatchSimulation({
    mode: "watch", releaseAfterMs: 0, labReleaseTimes: [0],
    scanIntervalMs: 100, sendIntervalMs: 100, selectionQueueMs: 500, maxRequests: 20,
  });
  const before = monitor.advanceTo(200);
  assert.equal(before.results[0].attempts, 3);
  assert.equal(monitor.stop().status, "stopping");
  const result = monitor.advanceTo(1000);
  assert.equal(result.status, "stopped");
  assert.equal(result.results[0].attempts, 3);
  assert.equal(result.results[0].receiverSelected, true);
  assert.equal(result.results[0].lab.receiverSelected, true);
});

test("invalid lab specifications are rejected before running a scenario", () => {
  assert.throws(() => createWatchSimulation({
    releaseTimes: [100, 200], labReleaseTimes: [100],
  }), /逐项对应/);
  assert.throws(() => createWatchSimulation({
    releaseAfterMs: 100, labReleaseTimes: [-1],
  }), /实验班虚拟释放时刻/);
  assert.throws(() => simulateCourseTimeline({
    mode: "handoff", handoffAt: agreedAt, competitionOffsetMs: 100, competitionSeat: "lab",
  }), /没有实验子班/);
});


test("large virtual queues retain responses after stop and allocate each target once", () => {
  const monitor = createWatchSimulation({ releaseTimes: [0, 0, 0, 0],
    scanIntervalMs: 1000, sendIntervalMs: 1, maxRequests: 2000, selectionQueueMs: 10000 });
  const pending = monitor.advanceTo(2000);
  assert.ok(pending.results.every(course => course.attempts === 2000 && course.outstanding === 2000));
  assert.equal(monitor.stop().status, "stopping");
  const final = monitor.advanceTo(12000);
  assert.equal(final.status, "stopped");
  assert.ok(final.results.every(course => course.receiverSelected && course.selectedAt === 10000 &&
    course.outstanding === 0 && course.attempts === 2000));
});
