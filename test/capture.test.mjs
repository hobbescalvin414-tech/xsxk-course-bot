import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  FileCredentialVault,
  parseSessionStoragePayload,
} from "../src/index.mjs";

test("parses token and active batch from browser session storage", () => {
  const credentials = parseSessionStoragePayload(
    JSON.stringify({
      token: "browser-token",
      batch: JSON.stringify({
        code: "batch-main",
        name: "2026-2027学年春季学期预选课",
      }),
    }),
  );

  assert.deepEqual(credentials, {
    token: "browser-token",
    batchId: "batch-main",
  });
  assert.throws(() => parseSessionStoragePayload("{}"));
});

test("credential vault writes a replaceable private JSON file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "xsxk-vault-test-"));
  const filePath = path.join(directory, "credentials.json");
  try {
    const vault = new FileCredentialVault(filePath);
    await vault.save({ token: "token-one", batchId: "batch-one" });
    await vault.save({ token: "token-two", batchId: "batch-two" });

    assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), {
      token: "token-two",
      batchId: "batch-two",
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
