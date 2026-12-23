import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyAddResponse,
  classifyGatewayFrame,
} from "../src/classifier.mjs";

test("queue, full, outside the window and closed have distinct outcomes", () => {
  const data = { clazzId: "x", operationType: "1" };
  for (const msg of ["已进入选课队列，请稍后", "已进入抢课队列", "排队中，请勿重复选课"]) {
    assert.equal(classifyAddResponse({ code: "200", msg }).kind, "queued");
    assert.equal(classifyGatewayFrame({ code: "200", msg, data }).kind, "queued");
  }
  for (const msg of ["不在选课时间内", "当前不在抢课时间内"]) {
    assert.equal(classifyAddResponse({ code: 500, msg }).reason, "not_open");
    assert.equal(classifyGatewayFrame({ code: 500, msg, data }).kind, "retry_failure");
  }
  assert.equal(classifyAddResponse({ code: 500, msg: "本轮次选课已结束" }).kind, "session_ended");
  assert.equal(classifyAddResponse({ code: 500, msg: "选课队列已满，请稍后" }).kind, "retry");
  assert.equal(classifyAddResponse({ code: 500, msg: "课程已满，请稍后" }).kind, "candidate_failed");
  assert.equal(classifyGatewayFrame({ code: 200, msg: "课程已满", data }).kind, "failure");
});

test("classifies add response branches", () => {
  assert.equal(classifyAddResponse({ code: 200 }).kind, "queued");
  assert.equal(classifyAddResponse({ code: 301 }).kind, "confirm");
  assert.equal(classifyAddResponse({ code: 401 }).kind, "auth_failed");
  assert.equal(classifyAddResponse({ code: 429 }).kind, "retry");
  assert.equal(
    classifyAddResponse({ code: 500, msg: "本轮次选课暂未开始" }).reason,
    "not_open",
  );
  assert.equal(
    classifyAddResponse({ code: 500, msg: "教学班人数已满" }).kind,
    "candidate_failed",
  );
  assert.equal(
    classifyAddResponse({ code: 500, msg: "系统繁忙，请稍后重试" }).kind,
    "retry",
  );
});

test("only an add success frame confirms success", () => {
  assert.equal(
    classifyGatewayFrame({
      code: 200,
      msg: "操作成功",
      data: { operationType: 1, clazzId: "class-a" },
    }).kind,
    "success",
  );
  assert.equal(classifyGatewayFrame({ code: 200, data: "heart" }), null);
  assert.equal(
    classifyGatewayFrame({
      code: 500,
      msg: "教学班人数已满",
      data: { operationType: 1, clazzId: "class-a" },
    }).kind,
    "failure",
  );
  assert.equal(
    classifyGatewayFrame({
      code: 500,
      msg: "系统繁忙，请稍后重试",
      data: { operationType: 1, clazzId: "class-a" },
    }).kind,
    "retry_failure",
  );
  assert.equal(
    classifyGatewayFrame({
      code: 200,
      data: { operationType: 2, clazzId: "class-a" },
    }).kind,
    "unrelated",
  );
});
