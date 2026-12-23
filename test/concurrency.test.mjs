import test from "node:test";
import assert from "node:assert/strict";

import { PriorityRequestGate } from "../src/concurrency.mjs";

test("priority gate caps active work and drains higher priority first", async () => {
  const gate = new PriorityRequestGate({ maxInFlight: 2 });
  const admitted = [];
  const first = await gate.acquire(5, new AbortController().signal);
  const second = await gate.acquire(5, new AbortController().signal);
  const pending = [
    gate.acquire(8, new AbortController().signal).then((release) => {
      admitted.push(8);
      return release;
    }),
    gate.acquire(1, new AbortController().signal).then((release) => {
      admitted.push(1);
      return release;
    }),
    gate.acquire(3, new AbortController().signal).then((release) => {
      admitted.push(3);
      return release;
    }),
  ];

  assert.equal(gate.active, 2);
  assert.equal(gate.queued, 3);
  first();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gate.active, 2);
  assert.deepEqual(admitted, [1]);

  second();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(admitted, [1, 3]);

  const releaseHighPriority = await pending[1];
  const releaseMiddlePriority = await pending[2];
  releaseHighPriority();
  const releaseLowPriority = await pending[0];
  releaseMiddlePriority();
  releaseLowPriority();
  assert.equal(gate.active, 0);
});
