import test from "node:test";
import assert from "node:assert/strict";

import {
  ResultInbox,
  SelectionEngine,
  ServerClock,
  StaticCredentialSource,
  TransportError,
} from "../src/index.mjs";

function campusTime(milliseconds) {
  return new Date(milliseconds + 8 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
}

function response(data = null, code = 200, msg = "操作成功") {
  return {
    httpStatus: 200,
    ok: true,
    code,
    msg,
    data,
    jsonParsed: true,
    timing: { startedAt: Date.now(), finishedAt: Date.now() },
  };
}

class FakeCourseServer {
  constructor({ classes, onAdd, preopenMs = 55 }) {
    this.classes = classes;
    this.onAdd = onAdd;
    this.selected = new Set();
    this.calls = [];
    this.openedAt = Date.now() + preopenMs;
    this.closedAt = this.openedAt + 5000;
    this.batchId = null;
  }

  setBatchId(batchId) {
    this.batchId = batchId;
  }

  async postForm(endpoint, fields) {
    this.calls.push({ endpoint, fields: { ...fields } });
    if (endpoint === "/web/now") {
      const current = Date.now();
      return {
        ...response({ currentTime: current }),
        timing: { startedAt: current - 1, finishedAt: current + 1 },
      };
    }
    if (endpoint === "/elective/seu/user") {
      return response({
        student: {
          XH: "test-student",
          electiveBatchList: [
            {
              code: "batch-main",
              name: "2026-2027学年春季学期预选课",
              typeCode: "02",
              beginTime: campusTime(this.openedAt),
              endTime: campusTime(this.closedAt),
            },
          ],
        },
      });
    }
    if (endpoint === "/elective/select") {
      return response([...this.selected].map((JXBID) => ({ JXBID })));
    }
    if (endpoint === "/elective/clazz/add") {
      return this.onAdd(fields);
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  }

  async postJson(endpoint, payload) {
    this.calls.push({ endpoint, fields: { ...payload } });
    if (endpoint !== "/elective/clazz/list") {
      throw new Error(`Unexpected endpoint: ${endpoint}`);
    }
    const rows = this.classes
      .filter((item) => item.clazzType === payload.teachingClassType)
      .map((item) => ({
        JXBID: item.clazzId,
        KCH: item.courseCode,
        KCM: item.courseName,
        SKJS: item.teacher,
        secretVal: item.secretVal,
        KRL: 50,
        YXRS: 0,
        SFYX: "0",
        SFYM: "0",
        SFCT: "0",
        hasTest: "0",
      }));
    return response({ total: rows.length, rows });
  }
}

function buildHarness({ classes, onAdd, preopenMs }) {
  const server = new FakeCourseServer({ classes, onAdd, preopenMs });
  const inbox = new ResultInbox({ now: Date.now });
  const gateway = {
    inbox,
    start: async () => {},
    stop: () => {},
  };
  const logs = [];
  const credentials = new StaticCredentialSource({
    token: "secret-test-token",
    batchId: "bootstrap-batch",
  });
  return { server, inbox, gateway, logs, credentials };
}

function engineFor({ server, gateway, logs, credentials, targets }) {
  return new SelectionEngine({
    client: server,
    credentials,
    targets,
    clock: new ServerClock(),
    gateway,
    logger: (event) => logs.push(event),
    options: {
      batchName: "2026-2027学年春季学期预选课",
      initialBurstSize: 1,
      maxInFlight: 8,
      launchIntervalMs: 30,
      notOpenRetryMs: 8,
      retryIntervalMs: 10,
      retryMaxIntervalMs: 40,
      queueWaitMs: 170,
      statusPollMs: 15,
      selectionCacheMs: 0,
      gatewayOpenWaitMs: 20,
      authRetryMs: 10,
      exhaustedCycleDelayMs: 20,
      catalogRefreshMinMs: 30,
      keepaliveIntervalMs: 60000,
    },
  });
}

const classCatalog = [
  {
    clazzId: "a-primary",
    clazzType: "TJKC",
    courseCode: "A",
    courseName: "课程甲",
    teacher: "甲老师",
    secretVal: "secret-a-primary",
  },
  {
    clazzId: "a-backup",
    clazzType: "TJKC",
    courseCode: "A",
    courseName: "课程甲",
    teacher: "乙老师",
    secretVal: "secret-a-backup",
  },
  {
    clazzId: "b-primary",
    clazzType: "TJKC",
    courseCode: "B",
    courseName: "课程乙",
    teacher: "丙老师",
    secretVal: "secret-b-primary",
  },
];

test("priority launch switches backup immediately after confirmed failure", async () => {
  const harness = buildHarness({
    classes: classCatalog,
    onAdd(fields) {
      if (fields.clazzId === "a-primary") {
        return response(null, 500, "教学班人数已满");
      }
      setTimeout(() => {
        harness.server.selected.add(fields.clazzId);
        harness.inbox.publish({
          code: 200,
          msg: "操作成功",
          data: { operationType: 1, clazzId: fields.clazzId },
        });
      }, 5);
      return response(null, 200);
    },
  });
  const engine = engineFor({
    ...harness,
    targets: [
      {
        id: "course-a",
        name: "课程甲",
        priority: 1,
        candidates: [
          { clazzId: "a-primary", clazzType: "TJKC" },
          { clazzId: "a-backup", clazzType: "TJKC" },
        ],
      },
      {
        id: "course-b",
        name: "课程乙",
        priority: 2,
        candidates: [{ clazzId: "b-primary", clazzType: "TJKC" }],
      },
    ],
  });

  const report = await engine.run();
  const addOrder = harness.server.calls
    .filter((item) => item.endpoint === "/elective/clazz/add")
    .map((item) => item.fields.clazzId);

  assert.equal(report.status, "completed");
  assert.deepEqual(addOrder, ["a-primary", "a-backup", "b-primary"]);
  assert.equal(report.targets[0].status, "selected");
  assert.equal(report.targets[0].switches, 1);
  assert.equal(report.targets[0].confirmation, "websocket");
  assert.equal(report.targets[1].status, "selected");
  assert.equal(report.targets.every((item) => item.selectionConfirmed), true);

  const serializedLogs = JSON.stringify(harness.logs);
  assert.equal(serializedLogs.includes("secret-"), false);
  assert.equal(serializedLogs.includes("secret-test-token"), false);
});

test("301 performs one explicit confirmation and keeps isConfirm on resubmit", async () => {
  const harness = buildHarness({
    classes: classCatalog,
    onAdd(fields) {
      if (fields.isConfirm !== "1") return response(null, 301, "请确认");
      setTimeout(() => {
        harness.server.selected.add(fields.clazzId);
        harness.inbox.publish({
          code: 200,
          data: { operationType: 1, clazzId: fields.clazzId },
        });
      }, 5);
      return response(null, 200);
    },
  });
  const engine = engineFor({
    ...harness,
    targets: [
      {
        id: "course-b",
        name: "课程乙",
        priority: 1,
        candidates: [{ clazzId: "b-primary", clazzType: "TJKC" }],
      },
    ],
  });

  const report = await engine.run();
  const forms = harness.server.calls
    .filter((item) => item.endpoint === "/elective/clazz/add")
    .map((item) => item.fields);

  assert.equal(report.status, "completed");
  assert.equal(forms.length, 2);
  assert.equal(forms[0].isConfirm, undefined);
  assert.equal(forms[1].isConfirm, "1");
  assert.equal(forms[1].secretVal, "secret-b-primary");
});

test("not-open responses retry the same primary until accepted", async () => {
  let attempts = 0;
  const harness = buildHarness({
    classes: classCatalog,
    onAdd(fields) {
      attempts += 1;
      if (attempts < 3) return response(null, 500, "本轮次选课暂未开始");
      setTimeout(() => {
        harness.server.selected.add(fields.clazzId);
        harness.inbox.publish({
          code: 200,
          data: { operationType: 1, clazzId: fields.clazzId },
        });
      }, 4);
      return response(null, 200);
    },
  });
  const engine = engineFor({
    ...harness,
    targets: [
      {
        id: "course-b",
        name: "课程乙",
        priority: 1,
        candidates: [{ clazzId: "b-primary", clazzType: "TJKC" }],
      },
    ],
  });

  const report = await engine.run();
  assert.equal(report.status, "completed");
  assert.equal(report.targets[0].attempts, 3);
  assert.equal(report.targets[0].switches, 0);
});

test("transient queue failure retries same class while authoritative polling can confirm", async () => {
  let accepted = 0;
  const harness = buildHarness({
    classes: classCatalog,
    onAdd(fields) {
      accepted += 1;
      if (accepted === 1) {
        setTimeout(() => {
          harness.inbox.publish({
            code: 500,
            msg: "系统繁忙，请稍后重试",
            data: { operationType: 1, clazzId: fields.clazzId },
          });
        }, 4);
      } else {
        setTimeout(() => {
          harness.server.selected.add(fields.clazzId);
        }, 12);
      }
      return response(null, 200);
    },
  });
  const engine = engineFor({
    ...harness,
    targets: [
      {
        id: "course-a",
        name: "课程甲",
        priority: 1,
        candidates: [
          { clazzId: "a-primary", clazzType: "TJKC" },
          { clazzId: "a-backup", clazzType: "TJKC" },
        ],
      },
    ],
  });

  const report = await engine.run();
  const addIds = harness.server.calls
    .filter((item) => item.endpoint === "/elective/clazz/add")
    .map((item) => item.fields.clazzId);

  assert.equal(report.status, "completed");
  assert.deepEqual(addIds, ["a-primary", "a-primary"]);
  assert.equal(report.targets[0].confirmation, "selection");
  assert.equal(report.targets[0].switches, 0);
});

async function preopenTrace(leadMs, failFinal = false, sync = null) {
  const openAt = Math.ceil(Date.now() / 1000) * 1000;
  let now = openAt - leadMs;
  const clock = {
    now: () => now,
    offsetMs: 0,
    sync() {
      if (sync) this.offsetMs = now === openAt - leadMs ? 1560 : sync.offset;
    },
    async waitUntil(time) { now = Math.max(now, time); },
  };
  const harness = buildHarness({
    classes: classCatalog,
    onAdd(fields) {
      harness.server.selected.add(fields.clazzId);
      harness.gateway.inbox.publish({
        code: 200, data: { operationType: 1, clazzId: fields.clazzId },
      });
      return response(null, 200);
    },
  });
  harness.server.openedAt = openAt;
  harness.server.closedAt = openAt + 5000;
  harness.gateway.inbox = new ResultInbox({ now: clock.now });
  const calls = [];
  for (const method of ["postForm", "postJson"]) {
    const original = harness.server[method].bind(harness.server);
    harness.server[method] = (endpoint, ...args) => {
      calls.push({ endpoint, remaining: openAt - now });
      if (sync?.stall && endpoint === "/web/now" &&
          calls.filter(c => c.endpoint === "/web/now").length > 1) {
        return new Promise(() => {});
      }
      if (sync?.failSamples && endpoint === "/web/now" && now > openAt - leadMs) {
        throw new TransportError("ETIMEDOUT");
      }
      if (failFinal && endpoint === "/elective/select" && openAt - now === 40000) {
        throw new TransportError("ETIMEDOUT");
      }
      return original(endpoint, ...args);
    };
  }
  const engine = new SelectionEngine({
    client: harness.server,
    credentials: harness.credentials,
    async syncSystemTime() {
      calls.push({ endpoint: "Windows", remaining: openAt - now });
      if (!sync || sync.failed) throw new Error("not authorized");
      return "ok";
    },
    targets: [
      ...(sync ? [{
        id: "course-a", name: "A", priority: 1,
        candidates: [{ clazzId: "a-primary", clazzType: "TJKC" }],
      }] : []),
      {
        id: "course-b",
        name: "课程乙",
        priority: sync ? 2 : 1,
        candidates: [{ clazzId: "b-primary", clazzType: "TJKC" }],
      },
    ],
    clock,
    gateway: harness.gateway,
    logger: (event) => harness.logs.push(event),
    options: {
      batchName: "2026-2027学年春季学期预选课",
      launchIntervalMs: 0,
      syncWindowsTime: Boolean(sync),
      firstCourseIntervalMs: 300,
      firstCourseLeadMs: 100,
      queueWaitMs: 80,
      statusPollMs: 10,
      gatewayOpenWaitMs: 10,
      exhaustedCycleDelayMs: 10,
    },
  });

  const report = await engine.run();
  assert.equal(report.status, "completed");
  assert.equal(calls.filter((c) => c.endpoint === "/elective/clazz/list").length, 1);
  const heartbeats = harness.logs.filter((e) => e.type === "keepalive");
  const reads = calls.filter((c) => c.endpoint === "/elective/select" && c.remaining > 0);
  return { heartbeats, reads: reads.map((c) => c.remaining), calls, logs: harness.logs };
}

test("Windows sync at T-60 keeps both heartbeats and uses the new server offset", async () => {
  const { reads, calls, logs } = await preopenTrace(120000, false, { offset: 100 });
  assert.deepEqual(calls.filter(c => c.endpoint === "Windows").map(c => c.remaining), [60000]);
  assert.deepEqual(reads, [120000, 60000, 40000]);
  assert.deepEqual(calls.filter(c => c.endpoint === "/web/now").map(c => c.remaining),
    [120000, 20000, 20000, 20000]);
  assert.equal(logs.some(e => e.type === "first_course_start"), false);
  assert.ok(calls.filter(c => c.endpoint === "/elective/clazz/add").every(c => c.remaining <= 0));
});

test("only a fresh positive offset above the threshold permits probing", async () => {
  const { logs } = await preopenTrace(90000, false, { offset: 1560 });
  assert.equal(logs.find(e => e.type === "first_course_start").windowMs, 1460);
  for (const config of [{ offset: -5000 }, { offset: 500, failed: true },
    { offset: 500, failSamples: true }, { offset: 500, late: true }]) {
    const result = await preopenTrace(config.late ? 45000 : 90000, false, config);
    assert.equal(result.logs.some(e => e.type === "first_course_start"), false);
    assert.equal(result.calls.filter(c => c.endpoint === "Windows").length, config.late ? 0 : 1);
    assert.equal(result.reads.at(-1), 40000);
  }
});

test("a stalled sample cannot hold up dispatch and no resampling starts inside T-15", async () => {
  const stalled = await preopenTrace(15200, false, { stall: true });
  assert.equal(stalled.logs.find(e => e.type === "clock_calibrated").samples, 0);
  const late = await preopenTrace(14999);
  assert.equal(late.calls.filter(c => c.endpoint === "/web/now").length, 1);
  assert.equal(late.logs.find(e => e.type === "clock_calibrated").samples, 0);
});

test("five-minute wait keeps alive every 60 s, once at T-40, then only checks time", async () => {
  const { heartbeats, reads, calls } = await preopenTrace(300000);
  assert.deepEqual(reads, [300000, 240000, 180000, 120000, 60000, 40000]);
  assert.deepEqual(heartbeats.map((e) => e.final), [false, false, false, false, true]);
  assert.ok(heartbeats.every((e) => e.ok));
  const last = calls.filter((c) => c.remaining > 0 && c.remaining < 40000);
  assert.deepEqual(last.map((c) => c.endpoint), Array(3).fill("/web/now"));
});

test("a failed final heartbeat is not retried or doubled when regular heartbeat coincides", async () => {
  const { heartbeats, reads } = await preopenTrace(100000, true);
  assert.deepEqual(reads, [100000, 40000]);
  assert.equal(heartbeats.length, 1);
  assert.equal(heartbeats[0].ok, false);
  assert.equal(heartbeats[0].final, true);
});

test("late startup loads once and skips a missed final heartbeat", async () => {
  const { heartbeats, reads } = await preopenTrace(20000);
  assert.deepEqual(reads, [20000]);
  assert.equal(heartbeats.length, 0);
});

test("priority waves share one global in-flight cap", async () => {
  const classes = Array.from({ length: 6 }, (_, index) => ({
    clazzId: `class-${index + 1}`,
    clazzType: "TJKC",
    courseCode: `C${index + 1}`,
    courseName: `课程${index + 1}`,
    teacher: `教师${index + 1}`,
    secretVal: `secret-${index + 1}`,
  }));
  let active = 0;
  let maxActive = 0;
  const submitted = [];
  const harness = buildHarness({
    classes,
    async onAdd(fields) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      submitted.push({ clazzId: fields.clazzId, at: Date.now() });
      await new Promise((resolve) => setTimeout(resolve, 100));
      active -= 1;
      harness.server.selected.add(fields.clazzId);
      harness.inbox.publish({
        code: 200,
        data: { operationType: 1, clazzId: fields.clazzId },
      });
      return response(null, 200);
    },
  });
  const engine = new SelectionEngine({
    client: harness.server,
    credentials: harness.credentials,
    targets: classes.map((item, index) => ({
      id: `target-${index + 1}`,
      name: item.courseName,
      priority: index + 1,
      candidates: [{ clazzId: item.clazzId, clazzType: item.clazzType }],
    })),
    clock: new ServerClock(),
    gateway: harness.gateway,
    logger: (event) => harness.logs.push(event),
    options: {
      batchName: "2026-2027学年春季学期预选课",
      maxInFlight: 3,
      initialBurstSize: 2,
      launchIntervalMs: 50,
      queueWaitMs: 250,
      statusPollMs: 20,
      gatewayOpenWaitMs: 10,
      exhaustedCycleDelayMs: 20,
    },
  });

  const report = await engine.run();

  assert.equal(report.status, "completed");
  assert.equal(submitted.length, 6);
  assert.equal(maxActive, 3);
  assert.deepEqual(
    new Set(submitted.slice(0, 2).map((item) => item.clazzId)),
    new Set(["class-1", "class-2"]),
  );
});

test("default burst launches ten immediately and keeps three prioritized", async () => {
  const classes = Array.from({ length: 13 }, (_, index) => ({
    clazzId: `stress-${index + 1}`,
    clazzType: "TJKC",
    courseCode: `S${index + 1}`,
    courseName: `并发课程${index + 1}`,
    teacher: `教师${index + 1}`,
    secretVal: `stress-secret-${index + 1}`,
  }));
  let active = 0;
  let maxActive = 0;
  const submitted = [];
  const harness = buildHarness({
    classes,
    preopenMs: 120,
    async onAdd(fields) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      submitted.push({ clazzId: fields.clazzId, at: Date.now() });
      await new Promise((resolve) => setTimeout(resolve, 180));
      active -= 1;
      harness.server.selected.add(fields.clazzId);
      harness.inbox.publish({
        code: 200,
        data: { operationType: 1, clazzId: fields.clazzId },
      });
      return response(null, 200);
    },
  });
  const engine = new SelectionEngine({
    client: harness.server,
    credentials: harness.credentials,
    targets: classes.map((item, index) => ({
      id: item.clazzId,
      name: item.courseName,
      priority: index + 1,
      candidates: [{ clazzId: item.clazzId, clazzType: item.clazzType }],
    })),
    clock: new ServerClock(),
    gateway: harness.gateway,
    logger: (event) => harness.logs.push(event),
    options: {
      batchName: "2026-2027学年春季学期预选课",
      queueWaitMs: 500,
      statusPollMs: 20,
      gatewayOpenWaitMs: 20,
      exhaustedCycleDelayMs: 20,
    },
  });

  const report = await engine.run();

  assert.equal(report.status, "completed");
  assert.equal(submitted.length, 13);
  assert.equal(maxActive, 10);
  assert.deepEqual(
    new Set(submitted.slice(0, 10).map((item) => item.clazzId)),
    new Set(classes.slice(0, 10).map((item) => item.clazzId)),
  );
  assert.deepEqual(
    submitted.slice(10).map((item) => item.clazzId),
    classes.slice(10).map((item) => item.clazzId),
  );
  const firstBurstSpread =
    Math.max(...submitted.slice(0, 10).map((item) => item.at)) -
    Math.min(...submitted.slice(0, 10).map((item) => item.at));
  assert.ok(
    firstBurstSpread < 100,
    `first burst spread was ${firstBurstSpread} ms`,
  );
});

async function runFirstCourseScenario({ offset, untilOpen, onAdd }) {
  const serverNow = () => Date.now() + offset;
  const inbox = new ResultInbox({ now: serverNow });
  const openAt = serverNow() + untilOpen;
  const submitted = [];
  const harness = buildHarness({
    classes: classCatalog,
    onAdd({ clazzId }) {
      submitted.push({ id: clazzId, elapsed: serverNow() - openAt });
      const confirm = (id) => {
        harness.server.selected.add(id);
        inbox.publish({ code: 200, data: { operationType: 1, clazzId: id } });
      };
      return onAdd(clazzId, submitted.length, confirm, inbox);
    },
  });
  harness.gateway.inbox = inbox;
  const original = harness.server.postForm.bind(harness.server);
  harness.server.postForm = async (endpoint, ...args) => {
    const result = await original(endpoint, ...args);
    if (endpoint === "/web/now") result.data.currentTime += offset;
    if (endpoint === "/elective/seu/user") {
      const batch = result.data.student.electiveBatchList[0];
      batch.beginTime = openAt;
      batch.endTime = openAt + 5000;
    }
    return result;
  };
  const engine = new SelectionEngine({
    client: harness.server,
    gateway: harness.gateway,
    credentials: harness.credentials,
    logger: (event) => harness.logs.push(event),
    targets: ["a-primary", "b-primary"].map((clazzId, index) => ({
      id: clazzId, priority: index + 1, candidates: [{ clazzId, clazzType: "TJKC" }],
    })),
    options: {
      batchName: "batch-main", initialBurstSize: 1, launchIntervalMs: 50,
      firstCourseIntervalMs: 300, firstCourseLeadMs: 300,
    },
  });
  const report = await engine.run();
  assert.equal(report.status, "completed");
  assert.ok(submitted.every(({ elapsed }) => elapsed >= 0));
  return { submitted, logs: harness.logs };
}

test("not-open keeps probing until the first course is confirmed", async () => {
  let firstSentAt;
  let retrySentAt;
  const { submitted, logs } = await runFirstCourseScenario({
    offset: 1560, untilOpen: 1100,
    async onAdd(id, attempt, confirm) {
      if (attempt === 1) {
        // Simulate preparing the request before the HTTP client sends it.
        await new Promise((resolve) => setTimeout(resolve, 25));
        const rejected = response(null, 500, "不在选课时间内");
        firstSentAt = rejected.timing.startedAt;
        return rejected;
      }
      if (attempt === 2) retrySentAt = Date.now();
      confirm(id);
      return response();
    },
  });
  assert.equal(logs.find((e) => e.type === "clock_calibrated").samples, 0);
  assert.deepEqual(submitted.map((s) => s.id), ["a-primary", "a-primary", "b-primary"]);
  assert.ok(retrySentAt - firstSentAt >= 300);
  assert.ok(submitted[2].elapsed < 1260);
  assert.equal(logs.find((e) => e.type === "first_course_release").selected, true);
});

test("negative offset skips probing and each not-open HTTP response waits 400 ms", async () => {
  const { submitted, logs } = await runFirstCourseScenario({
    offset: -5000, untilOpen: 50,
    onAdd(id, attempt, confirm) {
      if (id === "a-primary" && attempt === 1) return response(null, 500, "尚未开始");
      confirm(id);
      return response();
    },
  });
  assert.equal(logs.some((e) => e.type === "first_course_start"), false);
  assert.deepEqual(submitted.map((s) => s.id), ["a-primary", "b-primary", "a-primary"]);
  assert.ok(submitted[2].elapsed - submitted[0].elapsed >= 400);
});

test("an immediate not-open frame after admission uses the regular 400 ms delay", async () => {
  const { submitted, logs } = await runFirstCourseScenario({
    offset: 1560, untilOpen: 50,
    onAdd(id, attempt, confirm, inbox) {
      if (attempt === 1) {
        inbox.publish({ code: 500, msg: "尚未开始", data: { operationType: 1, clazzId: id } });
        return response(null, 200, "已进入选课队列");
      }
      confirm(id);
      return response();
    },
  });
  assert.equal(logs.find((e) => e.type === "first_course_release").reason, "queued");
  assert.deepEqual(submitted.map((s) => s.id), ["a-primary", "b-primary", "a-primary"]);
  assert.ok(submitted[2].elapsed - submitted[0].elapsed >= 400);
});

test("HTTP queue acknowledgement releases the next course before confirmation", async () => {
  const { submitted, logs } = await runFirstCourseScenario({
    offset: 1560, untilOpen: 50,
    onAdd(id, _attempt, confirm) {
      if (id === "b-primary") {
        confirm("a-primary");
        confirm(id);
      }
      return response(null, 200, "已进入选课队列");
    },
  });
  assert.deepEqual(submitted.map((s) => s.id), ["a-primary", "b-primary"]);
  assert.ok(submitted[1].elapsed - submitted[0].elapsed < 200);
  const releases = logs.filter((e) => e.type === "first_course_release");
  assert.equal(releases.length, 1);
  assert.equal(releases[0].reason, "queued");
  assert.equal(releases[0].selected, false);
  assert.ok(logs.findIndex((e) => e.type === "target_selected") > logs.indexOf(releases[0]));
});

test("matching WebSocket queue notice releases the schedule while HTTP is pending", async () => {
  let httpReturned = false;
  let releasedDuringRequest = false;
  const { submitted, logs } = await runFirstCourseScenario({
    offset: 1560, untilOpen: 50,
    async onAdd(id, _attempt, confirm, inbox) {
      if (id === "a-primary") {
        inbox.publish({ code: 200, msg: "已进入抢课队列", data: { operationType: 1, clazzId: id } });
        await new Promise((resolve) => setTimeout(resolve, 200));
        httpReturned = true;
      } else {
        releasedDuringRequest = !httpReturned;
        confirm("a-primary");
        confirm(id);
      }
      return response();
    },
  });
  assert.equal(releasedDuringRequest, true);
  assert.deepEqual(submitted.map((s) => s.id), ["a-primary", "b-primary"]);
  assert.equal(logs.find((e) => e.type === "first_course_release").reason, "queued");
});

test("unrelated queue notice and not-open still wait for the fallback deadline", async () => {
  const { submitted, logs } = await runFirstCourseScenario({
    offset: 500, untilOpen: 50,
    onAdd(id, attempt, confirm, inbox) {
      if (attempt === 1) {
        inbox.publish({ code: 200, msg: "已进入队列", data: { operationType: 1, clazzId: "other" } });
        return response(null, 500, "尚未开始");
      }
      confirm(id);
      return response();
    },
  });
  assert.ok(submitted.find((s) => s.id === "b-primary").elapsed >= 200);
  assert.equal(logs.find((e) => e.type === "first_course_release").reason, "deadline");
});

test("an offset below the lead skips the first-course window", async () => {
  const { submitted, logs } = await runFirstCourseScenario({
    offset: 100, untilOpen: 50,
    onAdd(id, _attempt, confirm) {
      confirm(id);
      return response(null, 200);
    },
  });
  assert.equal(logs.some((e) => e.type === "first_course_start"), false);
  assert.equal(submitted.length, 2);
});

test("a timeout requeues at the original priority before the next slot is assigned", async () => {
  const submitted = [];
  const harness = buildHarness({
    classes: classCatalog,
    async onAdd({ clazzId }) {
      submitted.push(clazzId);
      if (submitted.length === 1) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        throw new TransportError("ETIMEDOUT");
      }
      harness.server.selected.add(clazzId);
      harness.inbox.publish({ code: 200, data: { operationType: 1, clazzId } });
      return response(null, 200);
    },
  });
  const engine = new SelectionEngine({
    client: harness.server,
    credentials: harness.credentials,
    gateway: harness.gateway,
    targets: ["a-primary", "b-primary"].map((clazzId, index) => ({
      id: clazzId, priority: index + 1, candidates: [{ clazzId, clazzType: "TJKC" }],
    })),
    options: {
      batchName: "batch-main",
      maxInFlight: 1,
      initialBurstSize: 1,
      launchIntervalMs: 0,
    },
  });
  const report = await engine.run();
  assert.equal(report.status, "completed");
  assert.deepEqual(submitted, ["a-primary", "a-primary", "b-primary"]);
  assert.equal(report.targets[0].attempts, 2);
});

test("a WebSocket success received before HTTP timeout prevents a duplicate retry", async () => {
  let calls = 0;
  const harness = buildHarness({
    classes: classCatalog,
    onAdd(fields) {
      calls += 1;
      harness.server.selected.add(fields.clazzId);
      harness.inbox.publish({
        code: 200,
        data: { operationType: 1, clazzId: fields.clazzId },
      });
      throw new TransportError("ETIMEDOUT");
    },
  });
  const engine = engineFor({
    ...harness,
    targets: [
      {
        id: "course-b",
        name: "课程乙",
        priority: 1,
        candidates: [{ clazzId: "b-primary", clazzType: "TJKC" }],
      },
    ],
  });

  const report = await engine.run();

  assert.equal(report.status, "completed");
  assert.equal(report.targets[0].confirmation, "websocket");
  assert.equal(report.targets[0].attempts, 1);
  assert.equal(calls, 1);
});

test("queue notice alone retries the same class after 500 ms even with a slow status query", async () => {
  const submissions = [];
  const harness = buildHarness({
    classes: classCatalog,
    onAdd({ clazzId }) {
      submissions.push({ clazzId, at: Date.now() });
      const data = { operationType: 1, clazzId };
      if (submissions.length === 1) {
        harness.inbox.publish({ code: 200, msg: "已进入选课队列，请稍后", data });
      } else {
        harness.server.selected.add(clazzId);
        harness.inbox.publish({ code: 200, msg: "选课成功", data });
      }
      return response(null, 200, "已进入选课队列，请稍后");
    },
  });
  const originalPost = harness.server.postForm.bind(harness.server);
  let polling = false;
  let retriedDuringPoll = false;
  harness.server.postForm = async (endpoint, fields, options) => {
    if (endpoint === "/elective/select" && submissions.length === 1) {
      polling = true;
      await new Promise((resolve) => setTimeout(resolve, 700));
      polling = false;
    }
    if (endpoint === "/elective/clazz/add" && submissions.length === 1) {
      retriedDuringPoll = polling;
    }
    return originalPost(endpoint, fields, options);
  };
  const engine = new SelectionEngine({
    client: harness.server,
    gateway: harness.gateway,
    credentials: harness.credentials,
    options: { batchName: "batch-main", statusPollMs: 100, selectionCacheMs: 0 },
    targets: [{
      id: "a", priority: 1,
      candidates: ["a-primary", "a-backup"].map((clazzId) => ({ clazzId, clazzType: "TJKC" })),
    }],
  });
  const report = await engine.run();
  assert.deepEqual(submissions.map((s) => s.clazzId), ["a-primary", "a-primary"]);
  assert.ok(submissions[1].at - submissions[0].at >= 495);
  assert.equal(retriedDuringPoll, true);
  assert.equal(report.targets[0].confirmation, "websocket");
});

test("dropped request retries same class after the uncertain-result window", async () => {
  let calls = 0;
  const harness = buildHarness({
    classes: classCatalog,
    onAdd(fields) {
      calls += 1;
      if (calls === 1) throw new TransportError("ENETWORK");
      setTimeout(() => {
        harness.server.selected.add(fields.clazzId);
        harness.inbox.publish({
          code: 200,
          data: { operationType: 1, clazzId: fields.clazzId },
        });
      }, 5);
      return response(null, 200);
    },
  });
  const engine = engineFor({
    ...harness,
    targets: [
      {
        id: "course-b",
        name: "课程乙",
        priority: 1,
        candidates: [{ clazzId: "b-primary", clazzType: "TJKC" }],
      },
    ],
  });

  const report = await engine.run();
  const addIds = harness.server.calls
    .filter((item) => item.endpoint === "/elective/clazz/add")
    .map((item) => item.fields.clazzId);

  assert.equal(report.status, "completed");
  assert.equal(report.targets[0].attempts, 2);
  assert.deepEqual(addIds, ["b-primary", "b-primary"]);
});
