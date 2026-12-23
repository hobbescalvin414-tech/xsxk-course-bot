import test from "node:test";
import assert from "node:assert/strict";

import { ResultInbox } from "../src/result-hub.mjs";

test("result inbox caches early frames and resolves waiting course IDs", async () => {
  const inbox = new ResultInbox({ now: () => 100 });
  const early = inbox.publish({
    code: 200,
    msg: "操作成功",
    data: { operationType: 1, clazzId: "class-a" },
  });

  assert.equal(early.receivedAt, 100);
  assert.equal(
    (await inbox.waitFor("class-a", { after: 90, timeoutMs: 20 })).kind,
    "success",
  );

  const waiting = inbox.waitFor("class-b", { after: 100, timeoutMs: 200 });
  inbox.publish({
    code: 500,
    msg: "教学班人数已满",
    data: { operationType: 1, clazzId: "class-b" },
  });
  assert.equal((await waiting).kind, "failure");
  assert.equal(
    await inbox.waitFor("class-c", { after: 100, timeoutMs: 5 }),
    null,
  );
});
