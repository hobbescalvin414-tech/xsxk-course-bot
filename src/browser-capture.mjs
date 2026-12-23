import { spawn } from "node:child_process";
import { access, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CredentialManager, EnvironmentCredentialSource } from "./credentials.mjs";
import { XsxkHttpClient } from "./http-client.mjs";

const DEFAULT_PORT = 9222;
const DEFAULT_START_URL = "https://newxk.urp.seu.edu.cn/xsxk/profile/index.html";

function credentialError(message) {
  const error = new Error(message);
  error.kind = "credential";
  return error;
}

function parseMaybeJson(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function parseSessionStoragePayload(payload) {
  const parsed = parseMaybeJson(payload);
  if (!parsed || typeof parsed !== "object") {
    throw credentialError("Browser storage payload was invalid");
  }
  const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
  const batch = parseMaybeJson(parsed.batch);
  const batchId =
    typeof batch?.code === "string"
      ? batch.code.trim()
      : typeof parsed.batchId === "string"
        ? parsed.batchId.trim()
        : "";
  if (!token) throw credentialError("No login token is present in browser storage");
  if (!batchId) throw credentialError("No active batch is present in browser storage");
  return { token, batchId };
}

async function fetchJson(url, timeoutMs = 2000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`CDP returned HTTP ${response.status}`);
  return response.json();
}

async function evaluateInTarget(webSocketDebuggerUrl, timeoutMs = 3000) {
  const socket = new WebSocket(webSocketDebuggerUrl);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(credentialError("CDP connection timed out")), timeoutMs);
      socket.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      socket.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(credentialError("CDP connection failed"));
        },
        { once: true },
      );
    });

    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(credentialError("CDP evaluation timed out")), timeoutMs);
      const id = 1;
      socket.addEventListener("message", (event) => {
        let message;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (message.id !== id) return;
        clearTimeout(timer);
        if (message.error) reject(credentialError("CDP evaluation failed"));
        else resolve(message.result);
      });
      socket.send(
        JSON.stringify({
          id,
          method: "Runtime.evaluate",
          params: {
            expression:
              "JSON.stringify({token:sessionStorage.getItem('token'),batch:sessionStorage.getItem('currentBatch')})",
            returnByValue: true,
          },
        }),
      );
    });

    if (result?.exceptionDetails || typeof result?.result?.value !== "string") {
      throw credentialError("Browser session storage was unavailable");
    }
    return parseSessionStoragePayload(result.result.value);
  } finally {
    try {
      socket.close();
    } catch {
      // The debugging socket may already be closed.
    }
  }
}

export async function readBrowserCredentials({ port = DEFAULT_PORT, timeoutMs = 2000 } = {}) {
  const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`, timeoutMs);
  const pages = targets.filter(
    (target) => target.type === "page" && target.url?.includes("newxk.urp.seu.edu.cn/xsxk/"),
  );

  let lastError = credentialError("No course-selection page was found in Chrome");
  for (const page of pages) {
    try {
      return await evaluateInTarget(page.webSocketDebuggerUrl, timeoutMs);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export async function verifyBrowserCredentials(
  credentials,
  {
    baseUrl = "https://newxk.urp.seu.edu.cn/xsxk",
    fetchImpl = globalThis.fetch,
  } = {},
) {
  const source = new EnvironmentCredentialSource({
    env: {
      XSXK_TOKEN: credentials.token,
      XSXK_BOOTSTRAP_BATCH_ID: credentials.batchId,
    },
  });
  const client = new XsxkHttpClient({
    baseUrl,
    credentials: new CredentialManager(source),
    fetchImpl,
  });

  const now = await client.postForm("/web/now", {});
  if (Number(now.code) !== 200) return { valid: false, stage: "clock", code: now.code };

  const user = await client.postForm("/elective/seu/user", {
    batchId: credentials.batchId,
  });
  if (Number(user.code) !== 200) return { valid: false, stage: "profile", code: user.code };
  return { valid: true, tokenLength: credentials.token.length };
}

function candidateBrowserPaths(env) {
  const paths = [
    env.XSXK_BROWSER_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  return [...new Set(paths.filter(Boolean))];
}

export async function ensureCaptureBrowser({
  port = DEFAULT_PORT,
  env = process.env,
  startUrl = DEFAULT_START_URL,
} = {}) {
  try {
    await fetchJson(`http://127.0.0.1:${port}/json/version`, 1000);
    return { launched: false };
  } catch {
    // Start a separate browser so the user's ordinary browser profile stays untouched.
  }

  const profileDirectory = path.join(os.tmpdir(), "xsxk-capture-profile");
  await mkdir(profileDirectory, { recursive: true });
  let lastError = null;
  for (const executable of candidateBrowserPaths(env)) {
    try {
      await access(executable);
      const child = spawn(
        executable,
        [
          `--remote-debugging-port=${port}`,
          `--user-data-dir=${profileDirectory}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-popup-blocking",
          "--new-window",
          startUrl,
        ],
        { detached: true, stdio: "ignore" },
      );
      child.unref();
      return { launched: true, executable };
    } catch (error) {
      lastError = error;
    }
  }
  throw credentialError(
    lastError ? "Could not start Chrome or Edge for credential capture" : "No supported browser was found",
  );
}
