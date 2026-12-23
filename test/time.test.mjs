import test from "node:test";
import assert from "node:assert/strict";

import { parseServerTime, ServerClock } from "../src/time.mjs";

test("campus clock strings are parsed as UTC+8", () => {
  assert.equal(
    parseServerTime("2026-12-24 13:00:00").toISOString(),
    "2026-12-24T05:00:00.000Z",
  );
  assert.equal(parseServerTime(1797997625684).getTime(), 1797997625684);
});

test("server clock compensates for network midpoint offset", () => {
  const clock = new ServerClock({ localNow: () => 10_000 });
  const result = clock.sync(15_000, 9_900, 10_100);

  assert.deepEqual(result, { offsetMs: 5_000, roundTripMs: 200 });
  assert.equal(clock.now(), 15_000);
});

test("system time changes do not double-count the original server offset", () => {
  let local = 10000;
  const clock = new ServerClock({ localNow: () => local, offsetMs: 1500 });
  clock.holdServerTime();
  local += 1500;
  assert.ok(Math.abs(clock.now() - 11500) < 100);
  clock.sync(11550, local, local);
  assert.equal(clock.offsetMs, 50);
  assert.equal(clock.now(), 11550);
});
