import test from "node:test";
import assert from "node:assert/strict";
import { TransportError } from "../src/http-client.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RestrictedCourseFlowCheck, TEST_COURSE, SIGNAL_TEST_COURSE } from "../src/course-flow-check.mjs";

function mockEnvironment({ missingLab = false, target = TEST_COURSE,
  dropReply = "success", addReply = "success", addApplied = true, fullAtRecheck = false } = {}) {
  let now = Date.parse("2026-12-27T05:00:00Z");
  const calls = [], events = [];
  let targetLookups = 0;
  const clock = { now: () => now, async waitUntil(at) { now = Math.max(now, at); } };
  const theory = { clazzType: target.clazzType, courseCode: target.courseCode,
    clazzId: target.clazzId, courseName: target.name, teacher: target.teacher,
    hasTest: Boolean(target.testClazzId), hasBook: false, secretVal: "mock-only", capacity: 57,
    conflict: false, restricted: false, unavailable: false, full: false };
  const lab = { clazzId: target.testClazzId, courseCode: target.courseCode,
    capacity: 60, conflict: false, restricted: false, unavailable: false, full: false };
  const selected = new Map([
    ["other-class", { clazzId: "other-class" }],
    [theory.clazzId, { ...theory, testTeachingClassId: target.testClazzId ?? "" }],
  ]);
  if (target.testClazzId && !missingLab) selected.set(lab.clazzId, lab);
  const lookup = {
    clock,
    async connect() { return { name: "mock-only", canSelect: true }; },
    async calibrate() { return { offsetMs: -50, roundTripMs: 10 }; },
    async selected() { return new Map(selected); },
    async findTarget() {
      targetLookups++;
      return { ...theory, alreadySelected: selected.has(theory.clazzId),
        selectedCount: fullAtRecheck && targetLookups > 1 ? theory.capacity : selected.has(theory.clazzId) ? 52 : 51 };
    },
    async labs() { assert.ok(target.testClazzId); return [{ ...lab, alreadySelected: selected.has(lab.clazzId),
      selectedCount: selected.has(lab.clazzId) ? 52 : 51 }]; },
  };
  const client = {
    async postForm(endpoint, fields) {
      assert.equal(fields.clazzId, theory.clazzId);
      assert.equal(fields.clazzType, target.clazzType);
      calls.push({ endpoint, fields, at: now });
      let reply;
      if (endpoint === "/elective/clazz/del") {
        reply = dropReply;
        assert.equal(fields.testClazzId, undefined);
        selected.delete(theory.clazzId); selected.delete(lab.clazzId);
      } else if (endpoint === "/elective/clazz/add") {
        assert.equal(fields.testClazzId, target.testClazzId ?? undefined);
        reply = addReply;
        if (addApplied) {
          selected.set(theory.clazzId, { ...theory, testTeachingClassId: target.testClazzId ?? "" });
          if (target.testClazzId) selected.set(lab.clazzId, lab);
        }
      } else throw Error("unexpected write");
      if (reply === "timeout") throw new TransportError("ETIMEDOUT");
      return { code: reply === "success" ? 200 : 500, msg: reply,
        timing: { startedAt: now, finishedAt: now + 15 } };
    },
  };
  return { test: new RestrictedCourseFlowCheck({ lookup, client, target, emit: e => events.push(e) }),
    calls, events, selected };
}

test("restricted live-check workflow mock covers all modes, pairs lab and restores state", async () => {
  const env = mockEnvironment();
  const result = await env.test.run();
  assert.deepEqual(result.map(item => item.trigger), ["capacity_scan", "capacity_scan", "periodic_probe"]);
  assert.ok(result.every(item => item.restored));
  assert.equal(env.calls.length, 6);
  assert.deepEqual(env.calls.map(call => call.endpoint), [
    "/elective/clazz/del", "/elective/clazz/add", "/elective/clazz/del",
    "/elective/clazz/add", "/elective/clazz/del", "/elective/clazz/add",
  ]);
  assert.ok(env.calls.slice(1).every((call, index) => call.at - env.calls[index].at >= 3000));
  assert.ok(env.selected.has("other-class"));
  assert.ok(env.selected.has(TEST_COURSE.clazzId));
  assert.ok(env.selected.has(TEST_COURSE.testClazzId));
  assert.ok(env.events.some(event => event.mode === "hybrid" && event.event === "scheduler_released" &&
    event.pendingScanCancelled));
});

test("restricted workflow refuses an unexpected starting enrollment before any mutation", async () => {
  const env = mockEnvironment({ missingLab: true });
  await assert.rejects(env.test.run(["watch"]), /均为原始已选状态/);
  assert.equal(env.calls.length, 0);
});

test("restricted workflow rejects unknown modes before performing any write", async () => {
  const env = mockEnvironment();
  await assert.rejects(env.test.run(["other"]), /无效/);
  assert.equal(env.calls.length, 0);
});



test("ordinary approved class uses the same hybrid flow without a lab or duplicate write", async () => {
  const env = mockEnvironment({ target: SIGNAL_TEST_COURSE });
  const result = await env.test.run(["hybrid"]);
  assert.deepEqual(result, [{ mode: "hybrid", trigger: "periodic_probe", restored: true }]);
  assert.deepEqual(env.calls.map(call => call.endpoint), ["/elective/clazz/del", "/elective/clazz/add"]);
  assert.ok(env.calls.every(call => call.fields.clazzId === SIGNAL_TEST_COURSE.clazzId &&
    call.fields.testClazzId === undefined));
  assert.ok(env.events.some(event => event.event === "scheduler_released" && event.pendingScanCancelled));
  assert.deepEqual([...env.selected.keys()].sort(), [SIGNAL_TEST_COURSE.clazzId, "other-class"].sort());
});


test("uncertain drop and add replies use the actual selected list without duplicate writes", async () => {
  const env = mockEnvironment({ target: SIGNAL_TEST_COURSE, dropReply: "timeout", addReply: "error" });
  const result = await env.test.run(["watch"]);
  assert.equal(result[0].restored, true);
  assert.equal(env.calls.length, 2);
  assert.ok(env.events.some(event => event.event === "drop_result_uncertain"));
  assert.ok(env.events.some(event => event.event === "add_result_uncertain"));
  assert.ok(env.events.some(event => event.event === "restored"));
});

test("a failed and unconfirmed add is not repeated", async () => {
  const env = mockEnvironment({ target: SIGNAL_TEST_COURSE, addReply: "timeout", addApplied: false });
  await assert.rejects(env.test.run(["hybrid"]), /尚未确认/);
  assert.equal(env.calls.filter(call => call.endpoint === "/elective/clazz/add").length, 1);
  assert.ok(env.events.some(event => event.event === "confirmation_timeout"));
});

test("a second invocation cannot race an active restricted check", async () => {
  const env = mockEnvironment({ target: SIGNAL_TEST_COURSE });
  const first = env.test.run(["watch"]);
  await assert.rejects(env.test.run(["hybrid"]), /正在运行/);
  assert.equal((await first)[0].restored, true);
  assert.equal(env.calls.length, 2);
});

test("scheduled drop aborts if the original class fills during the countdown", async () => {
  const env = mockEnvironment({ target: SIGNAL_TEST_COURSE, fullAtRecheck: true });
  await assert.rejects(env.test.run(["handoff"]), /余量不足/);
  assert.equal(env.calls.length, 0);
  assert.equal(env.selected.has(SIGNAL_TEST_COURSE.clazzId), true);
});


test("live verification CLI rejects ambiguous targets or modes before accessing credentials", () => {
  const script = fileURLToPath(new URL("../bin/verify-course-flows.mjs", import.meta.url));
  for (const args of [["--confirm-test"], ["--confirm-test", "--course", "signal", "--mode", "typo"],
    ["--confirm-test", "--course", "other", "--mode", "watch"]]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /明确指定/);
  }
});
