import test from "node:test";
import assert from "node:assert/strict";

import {
  StaticCredentialSource,
  CredentialManager,
  XsxkHttpClient,
} from "../src/index.mjs";

test("HTTP client attaches raw authorization and bootstrap batch headers", async () => {
  let request = null;
  const client = new XsxkHttpClient({
    credentials: new CredentialManager(
      new StaticCredentialSource({ token: "raw-token-value", batchId: "bootstrap-id" }),
    ),
    fetchImpl: async (url, options) => {
      request = { url, options };
      return {
        status: 200,
        ok: true,
        async text() {
          return JSON.stringify({ code: 200, msg: "操作成功", data: { currentTime: 123 } });
        },
      };
    },
  });

  const result = await client.postForm("/web/now", {});

  assert.equal(result.code, 200);
  assert.equal(request.options.headers.Authorization, "raw-token-value");
  assert.equal(request.options.headers.batchId, "bootstrap-id");
  assert.equal(
    request.options.headers["Content-Type"],
    "application/x-www-form-urlencoded;charset=UTF-8",
  );
  assert.equal(request.options.body, "");
});
