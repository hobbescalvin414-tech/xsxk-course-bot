import test from "node:test";
import assert from "node:assert/strict";
import { ServerClock } from "../src/time.mjs";
import {
  SchoolCourseLookup, courseAvailability, normalizeCourseTarget, publicCourse,
} from "../src/course-operations.mjs";

const target = { clazzType: "TJKC", courseCode: "TEST101", clazzId: "TEST-01" };

function response(data, timing = { startedAt: 1000, finishedAt: 1020 }) {
  return { code: 200, httpStatus: 200, data, timing };
}

function makeClient() {
  const calls = [];
  const client = {
    setBatchId(id) { this.batchId = id; },
    async postForm(endpoint, body) {
      calls.push({ endpoint, body });
      if (endpoint === "/elective/seu/user") {
        return response({ student: { electiveBatchList: [{
          code: "batch", name: "测试轮次", typeCode: "02", canSelect: "1",
          beginTime: "2026-12-24 13:00:00", endTime: "2026-12-30 16:00:00",
        }] } });
      }
      if (endpoint === "/web/now") return response({ currentTime: 995 });
      if (endpoint === "/elective/clazz/test/list") {
        return response([{ JXBID: "LAB-01", KCH: "TEST101", KCM: "测试实验班",
          KRL: 25, YXRS: 10, SFYM: "0", SFCT: "0", SFXZXK: "", XKSM: "0" }]);
      }
      if (endpoint === "/elective/select") return response([
        { JXBID: "TEST-01", KCH: "TEST101", SFYX: "1", hasTest: "1",
          testTeachingClassID: "LAB-01", secretVal: "private" },
        { JXBID: "LAB-01", KCH: "TEST101", SFYX: "1", secretVal: "private" },
      ]);
      throw Error("Unexpected endpoint: " + endpoint);
    },
    async postJson(endpoint, body) {
      calls.push({ endpoint, body });
      assert.equal(endpoint, "/elective/clazz/list");
      return response({ total: 1, rows: [{
        KCH: "TEST101", KCM: "测试理论课", tcList: [{
          JXBID: "TEST-01", KRL: 30, YXRS: 20, SFYM: "0", SFYX: "1",
          hasTest: "1", testTeachingClassID: "LAB-01", secretVal: "private",
        }],
      }] });
    },
  };
  return { client, calls };
}

function lookup() {
  const { client, calls } = makeClient();
  return { service: new SchoolCourseLookup({
    client, credentials: { get: async () => ({ batchId: "batch" }) },
    clock: new ServerClock({ localNow: () => 1020 }),
  }), calls };
}

test("read-only lookup uses exact teaching class and targeted course keyword", async () => {
  const { service, calls } = lookup();
  const batch = await service.connect();
  assert.equal(batch.name, "测试轮次");
  const course = await service.findTarget(target);
  assert.equal(course.clazzId, target.clazzId);
  assert.equal(course.testTeachingClassId, "LAB-01");
  assert.equal(courseAvailability(course), "selected");
  const request = calls.find(call => call.endpoint === "/elective/clazz/list");
  assert.equal(request.body.KEY, "TEST101");
  assert.equal(request.body.teachingClassType, "TJKC");
  assert.equal(await service.findTarget({ ...target, clazzId: "other" }), null);
  assert.equal(await service.findTarget({ ...target, courseCode: "other" }), null);
});

test("lab query uses theory class ID and maps availability without exposing secrets", async () => {
  const { service, calls } = lookup();
  const labs = await service.labs(target);
  assert.equal(labs[0].clazzId, "LAB-01");
  assert.equal(courseAvailability(labs[0], { lab: true }), "available");
  const request = calls.find(call => call.endpoint === "/elective/clazz/test/list");
  assert.deepEqual(request.body, { clazzType: "TJKC", clazzId: "TEST-01" });
  const selected = await service.selected();
  assert.equal(selected.get("TEST-01").testTeachingClassId, "LAB-01");
  assert.equal(selected.has("LAB-01"), true);
  const publicRow = publicCourse(selected.get("TEST-01"));
  assert.equal(publicRow.secretAvailable, true);
  assert.ok(!("secretVal" in publicRow));
  assert.ok(calls.every(call => [
    "/elective/seu/user", "/web/now", "/elective/clazz/list",
    "/elective/clazz/test/list", "/elective/select",
  ].includes(call.endpoint)));
});

test("calibration compensates for local and server clock offset", async () => {
  const { service } = lookup();
  const result = await service.calibrate({ samples: 1 });
  assert.equal(result.offsetMs, -15);
  assert.equal(result.roundTripMs, 20);
  assert.equal(result.serverTime, 1005);
});

test("availability detects capacity, conflicts and restrictions", () => {
  const base = { capacity: 10, selectedCount: 9, secretVal: "test" };
  assert.equal(courseAvailability(base), "available");
  assert.equal(courseAvailability({ ...base, selectedCount: 10 }), "full");
  assert.equal(courseAvailability({ ...base, unavailable: true }), "full");
  assert.equal(courseAvailability({ ...base, conflict: true }), "conflict");
  assert.equal(courseAvailability({ ...base, restricted: true }), "restricted");
  assert.throws(() => normalizeCourseTarget({ ...target, clazzType: "ALLKC" }));
});


test("malformed selected lists cannot be mistaken for an empty enrollment", async () => {
  const { client } = makeClient();
  const service = new SchoolCourseLookup({ client, credentials: { get: async () => ({ batchId: "batch" }) } });
  client.postForm = async () => response(null);
  await assert.rejects(service.selected(), /列表格式无效/);
  client.postForm = async () => response([{ KCH: "TEST101" }]);
  await assert.rejects(service.selected(), /缺少教学班编号/);
  client.postForm = async () => ({ ...response([]), ok: false, httpStatus: 500 });
  await assert.rejects(service.selected(), /查询失败/);
  client.postForm = async () => response([]);
  assert.equal((await service.selected()).size, 0);
});

test("target lookup advances to the next full page when the total is omitted", async () => {
  const { client } = makeClient();
  const service = new SchoolCourseLookup({ client, credentials: { get: async () => ({ batchId: "batch" }) } });
  client.postJson = async (endpoint, body) => response({ rows: body.pageNumber === 1
    ? Array.from({ length: 100 }, (_, index) => ({ KCH: "TEST101", JXBID: "OTHER-" + index }))
    : [{ KCH: "TEST101", JXBID: "TEST-01" }] });
  assert.equal((await service.findTarget(target)).clazzId, target.clazzId);
});
