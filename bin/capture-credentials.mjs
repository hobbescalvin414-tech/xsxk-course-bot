#!/usr/bin/env node

import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  ensureCaptureBrowser,
  readBrowserCredentials,
  verifyBrowserCredentials,
} from "../src/browser-capture.mjs";
import { FileCredentialVault } from "../src/credential-store.mjs";
import { delay } from "../src/time.mjs";

const DEFAULT_OUTPUT = path.join(os.tmpdir(), "xsxk-credentials.json");

function parseArguments(argv) {
  const result = {
    port: 9222,
    output: DEFAULT_OUTPUT,
    intervalMs: 500,
    watch: false,
    launch: true,
    timeoutMs: 0,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--watch") result.watch = true;
    else if (argument === "--no-launch") result.launch = false;
    else if (argument === "--port") result.port = Number(argv[++index]);
    else if (argument === "--output") result.output = path.resolve(argv[++index]);
    else if (argument === "--interval-ms") result.intervalMs = Number(argv[++index]);
    else if (argument === "--timeout-ms") result.timeoutMs = Number(argv[++index]);
    else throw new Error(`Unknown argument: ${argument}`);
  }
  for (const key of ["port", "intervalMs"]) {
    if (!Number.isFinite(result[key]) || result[key] < 0) {
      throw new TypeError(`${key} must be a non-negative number`);
    }
  }
  if (!Number.isFinite(result.timeoutMs) || result.timeoutMs < 0) {
    throw new TypeError("timeoutMs must be a non-negative number");
  }
  return result;
}

function timestamp() {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

function log(message) {
  console.log(`[${timestamp()}] ${message}`);
}

export async function runCredentialCapture(options) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  const vault = new FileCredentialVault(options.output);
  let lastSavedFingerprint = "";
  const startedAt = Date.now();
  log("凭证捕获已启动；只读取当前选课标签页的登录状态");

  if (options.launch) {
    const browser = await ensureCaptureBrowser({ port: options.port });
    log(browser.launched ? "已启动独立抓包浏览器，请在窗口中登录" : "已连接现有抓包浏览器");
  }

  try {
    while (!controller.signal.aborted) {
      try {
        const credentials = await readBrowserCredentials({ port: options.port });
        const fingerprint = `${credentials.token}:${credentials.batchId}`;
        if (fingerprint === lastSavedFingerprint) {
          await delay(options.intervalMs, controller.signal).catch(() => {});
          continue;
        }
        const verification = await verifyBrowserCredentials(credentials);
        if (verification.valid) {
          await vault.save(credentials);
          lastSavedFingerprint = fingerprint;
          log(
            `凭证有效，已安全保存到 ${vault.filePath}，令牌长度 ${credentials.token.length}`,
          );
          if (!options.watch) return { saved: true, output: vault.filePath };
        } else if (lastSavedFingerprint === "") {
          log("已看到浏览器登录状态，等待服务端确认");
        }
      } catch (error) {
        if (error?.kind !== "credential" && lastSavedFingerprint === "") {
          log("暂时无法读取登录标签页，继续等待");
        }
      }

      if (
        options.timeoutMs > 0 &&
        Date.now() - startedAt >= options.timeoutMs &&
        !options.watch
      ) {
        throw new Error("Credential capture timed out");
      }
      await delay(options.intervalMs, controller.signal).catch(() => {});
    }
    return { saved: false, aborted: true, output: vault.filePath };
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const options = parseArguments(process.argv.slice(2));
    const result = await runCredentialCapture(options);
    if (result.aborted) process.exitCode = 130;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
