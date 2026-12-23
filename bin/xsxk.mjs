#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ensureCaptureBrowser, verifyBrowserCredentials } from "../src/browser-capture.mjs";
import { normalizeOptions, normalizeTargets } from "../src/config.mjs";
import {
  CredentialManager,
  DEFAULT_CREDENTIAL_PATH,
  FileCredentialSource,
  SelectionEngine,
  ServerClock,
  XsxkHttpClient,
  acquireCredentials,
  extractSelectedIds,
  watchBrowserCredentials,
} from "../src/index.mjs";
import {
  responseRequiresLogin,
  responseSucceeded,
} from "../src/http-client.mjs";
import { delay } from "../src/time.mjs";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const scriptPath = fileURLToPath(import.meta.url);
const defaultConfigPath = path.join(projectRoot, "config", "recommended.json");
const stateDirectory = process.env.XSXK_STATE_DIR
  ? path.resolve(process.env.XSXK_STATE_DIR)
  : path.join(os.tmpdir(), "xsxk-bot");
const runtimePath = path.join(stateDirectory, "runtime.json");
const heartbeatStatePath = path.join(stateDirectory, "heartbeat.json");
const lastReportPath = path.join(stateDirectory, "last-report.json");
const runnerLogPath = path.join(stateDirectory, "runner.log");
const heartbeatLogPath = path.join(stateDirectory, "heartbeat.log");
const activePlanPath = path.join(stateDirectory, "active-plan.json");
const planLockPath = path.join(stateDirectory, "plan.lock");

class CliError extends Error {
  constructor(message, { code = "CLI_ERROR", exitCode = 1 } = {}) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

function timestamp() {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

function humanLog(message) {
  console.log(`[${timestamp()}] ${message}`);
}

function formatCampusTime(milliseconds) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(milliseconds));
}

function parseArguments(argv) {
  const command = argv[0] ?? "help";
  const allowed = new Set([
    "help",
    "import",
    "reorder",
    "login",
    "check",
    "run",
    "keepalive",
    "heartbeat",
    "status",
    "report",
    "stop",
  ]);
  if (!allowed.has(command)) {
    throw new CliError(`Unknown command: ${command}`, {
      code: "UNKNOWN_COMMAND",
    });
  }

  const choices = {
    config: null,
    credentials: DEFAULT_CREDENTIAL_PATH,
    port: 9222,
    timeoutMs: 0,
    intervalMs: 60000,
    launch: true,
    json: false,
    jsonLines: false,
    detach: false,
    force: false,
    offline: false,
    once: false,
    planFile: null,
    revision: null,
    order: null,
    stopTarget: "all",
  };

  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--json") choices.json = true;
    else if (argument === "--json-lines") choices.jsonLines = true;
    else if (
      argument === "--detach" &&
      ["run", "keepalive", "heartbeat"].includes(command)
    ) {
      choices.detach = true;
    }
    else if (argument === "--force" && command === "login") choices.force = true;
    else if (argument === "--offline" && command === "status") choices.offline = true;
    else if (argument === "--once" && ["keepalive", "heartbeat"].includes(command)) {
      choices.once = true;
    }
    else if (argument === "--no-launch") choices.launch = false;
    else if (argument === "--config") choices.config = path.resolve(argv[++index]);
    else if (argument === "--credentials") {
      choices.credentials = path.resolve(argv[++index]);
    } else if (argument === "--port") choices.port = Number(argv[++index]);
    else if (argument === "--timeout-ms") choices.timeoutMs = Number(argv[++index]);
    else if (argument === "--interval-ms") choices.intervalMs = Number(argv[++index]);
    else if (command === "reorder" && !argument.startsWith("--") && !choices.revision) {
      choices.revision = argument;
    } else if (command === "reorder" && argument.startsWith("[") && !choices.order) {
      choices.order = JSON.parse(argument);
    } else if (command === "import" && !argument.startsWith("--") && !choices.planFile) {
      choices.planFile = path.resolve(argument);
    } else if (
      command === "stop" &&
      !argument.startsWith("--") &&
      ["run", "keepalive", "heartbeat", "all"].includes(argument)
    ) {
      choices.stopTarget = argument === "heartbeat" ? "keepalive" : argument;
    }
    else throw new CliError(`Unknown argument for ${command}: ${argument}`, {
      code: "UNKNOWN_ARGUMENT",
    });
  }

  if (choices.json && choices.jsonLines) {
    throw new CliError("--json and --json-lines cannot be used together", {
      code: "CONFLICTING_OUTPUT",
    });
  }
  if (choices.jsonLines && !["login", "run", "keepalive", "heartbeat"].includes(command)) {
    throw new CliError("--json-lines is only supported by login, run and keepalive", {
      code: "INVALID_OUTPUT_MODE",
    });
  }
  if (!Number.isFinite(choices.port) || choices.port < 0) {
    throw new CliError("--port must be a non-negative number", {
      code: "INVALID_PORT",
    });
  }
  if (!Number.isFinite(choices.timeoutMs) || choices.timeoutMs < 0) {
    throw new CliError("--timeout-ms must be a non-negative number", {
      code: "INVALID_TIMEOUT",
    });
  }
  if (!Number.isFinite(choices.intervalMs) || choices.intervalMs < 1000) {
    throw new CliError("--interval-ms must be at least 1000", {
      code: "INVALID_INTERVAL",
    });
  }
  if (command === "import" && !choices.planFile) {
    throw new CliError("Usage: xsxk import <plan.json>", {
      code: "PLAN_FILE_REQUIRED",
    });
  }
  if (command === "heartbeat") return { command: "keepalive", options: choices };
  return { command, options: choices };
}

async function readJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function writeJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  try {
    await writeFile(temporaryPath, serialized, "utf8");
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function acquireProcessLock(lockPath, metadata, { label = "process" } = {}) {
  await mkdir(stateDirectory, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx");
      const state = {
        ...metadata,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        status: "starting",
      };
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8");
      await handle.close();
      let writes = Promise.resolve();
      return {
        state,
        update(patch) {
          Object.assign(state, patch);
          writes = writes
            .catch(() => {})
            .then(() => writeJson(lockPath, state));
          return writes;
        },
        async release() {
          await writes.catch(() => {});
          const current = await readJson(lockPath);
          if (current?.pid === process.pid) {
            await rm(lockPath, { force: true }).catch(() => {});
          }
        },
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let existing = await readJson(lockPath);
      if (!existing) {
        // The lock owner may still be writing its PID.
        await delay(100);
        existing = await readJson(lockPath);
      }
      if (existing && processAlive(existing.pid)) {
        throw new CliError(`Another ${label} is active (PID ${existing.pid})`, {
          code: "ALREADY_RUNNING",
          exitCode: 2,
        });
      }
      await rm(lockPath, { force: true }).catch(() => {});
    }
  }
  throw new CliError("Could not acquire the runner lock", {
    code: "LOCK_FAILED",
  });
}

async function stopProcessAt(lockPath, { graceMs = 3000 } = {}) {
  const state = await readJson(lockPath);
  if (!state || !processAlive(state.pid)) {
    await rm(lockPath, { force: true }).catch(() => {});
    return { stopped: false, reason: "not_running" };
  }

  const pid = state.pid;
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if (error?.code !== "ESRCH") throw error;
  }

  const attempts = Math.max(1, Math.ceil(graceMs / 100));
  for (let attempt = 0; attempt < attempts && processAlive(pid); attempt += 1) {
    await delay(100);
  }

  let forced = false;
  if (processAlive(pid)) {
    forced = true;
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      if (error?.code !== "ESRCH") throw error;
    }
    for (let attempt = 0; attempt < 10 && processAlive(pid); attempt += 1) {
      await delay(100);
    }
  }
  if (processAlive(pid)) {
    throw new CliError(`Could not stop process ${pid}`, {
      code: "STOP_FAILED",
      exitCode: 1,
    });
  }
  await rm(lockPath, { force: true }).catch(() => {});
  return {
    stopped: true,
    pid,
    command: state.command ?? null,
    forced,
  };
}

async function resolveConfigPath(options) {
  if (options.config) return options.config;
  const active = await readJson(activePlanPath);
  return active ? activePlanPath : defaultConfigPath;
}

async function loadPlan(configPath) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(configPath, "utf8"));
  } catch (error) {
    throw new CliError(`Cannot read plan: ${error.message}`, {
      code: "INVALID_PLAN",
    });
  }
  let targets;
  let options;
  try {
    targets = normalizeTargets(parsed.targets);
    options = normalizeOptions(parsed.options ?? {});
  } catch (error) {
    throw new CliError(`Invalid plan: ${error.message}`, {
      code: "INVALID_PLAN",
    });
  }
  if (!options.batchName && !options.batchSelector) {
    throw new CliError("Plan must define options.batchName or options.batchSelector", {
      code: "INVALID_PLAN",
    });
  }
  const revision = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
  return { targets, options, parsed, revision };
}

function summarizePlan(plan) {
  return {
    revision: plan.revision,
    batchName:
      plan.options.batchName ??
      (typeof plan.options.batchSelector === "string"
        ? plan.options.batchSelector
        : "custom batchSelector"),
    targetCount: plan.targets.length,
    candidateCount: plan.targets.reduce(
      (count, target) => count + target.candidates.length,
      0,
    ),
    concurrency: {
      maxInFlight: plan.options.maxInFlight,
      initialBurstSize: plan.options.initialBurstSize,
      launchIntervalMs: plan.options.launchIntervalMs,
      submitTimeoutMs: plan.options.submitTimeoutMs,
      queueWaitMs: plan.options.queueWaitMs,
      firstCourseIntervalMs: plan.options.firstCourseIntervalMs,
      firstCourseLeadMs: plan.options.firstCourseLeadMs,
    },
    keepaliveIntervalMs: plan.options.keepaliveIntervalMs,
    syncWindowsTime: plan.options.syncWindowsTime,
    finalKeepaliveBeforeOpenMs: plan.options.finalKeepaliveBeforeOpenMs,
    targets: plan.targets.map((target) => ({
      id: target.id,
      name: target.name,
      priority: target.priority,
      candidates: target.candidates.map((candidate) => ({
        clazzId: candidate.clazzId,
        clazzType: candidate.clazzType,
        name: candidate.name,
      })),
    })),
  };
}

function initialRunProgress(plan) {
  return {
    phase: "preparing",
    batchName: plan.options.batchName ?? null,
    opensAt: null,
    closesAt: null,
    selected: 0,
    total: plan.targets.length,
    lastHeartbeatAt: null,
    authenticationIssueAt: null,
    targets: plan.targets.map((target) => ({
      id: target.id,
      name: target.name,
      priority: target.priority,
      status: "waiting",
      clazzId: null,
      candidateName: null,
      teacher: null,
      attempts: 0,
      switches: 0,
      lastKind: null,
      reason: null,
    })),
  };
}

async function probeService({ timeoutMs = 3000 } = {}) {
  const checkedAt = new Date().toISOString();
  try {
    const response = await fetch(
      "https://newxk.urp.seu.edu.cn/xsxk/web/now",
      {
        method: "POST",
        headers: {
          Accept: "application/json, text/plain, */*",
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
          Origin: "https://newxk.urp.seu.edu.cn",
          Referer: "https://newxk.urp.seu.edu.cn/xsxk/profile/index.html",
        },
        body: "",
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    const parsed = await response.json().catch(() => null);
    return {
      reachable: true,
      checkedAt,
      httpStatus: response.status,
      code: parsed?.code ?? null,
      serverTime: parsed?.data?.currentTime ?? null,
    };
  } catch (error) {
    return {
      reachable: false,
      checkedAt,
      error:
        error?.name === "TimeoutError"
          ? "timeout"
          : error?.cause?.code ?? error?.code ?? "network_error",
    };
  }
}

function createRunMonitor(runtime, plan) {
  const progress = initialRunProgress(plan);
  const targets = new Map(progress.targets.map((target) => [target.id, target]));
  let flushTimer = null;
  let pendingPatch = {};

  function snapshot() {
    return {
      ...progress,
      targets: progress.targets.map((target) => ({ ...target })),
    };
  }

  async function flush(patch = {}) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    Object.assign(pendingPatch, patch);
    const next = pendingPatch;
    pendingPatch = {};
    await runtime.update({
      ...next,
      progress: snapshot(),
    }).catch(() => {});
  }

  function schedule(patch = {}) {
    Object.assign(pendingPatch, patch);
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush().catch(() => {});
    }, 150);
    flushTimer.unref?.();
  }

  return {
    async handle(event) {
      if (event.type === "system_clock") {
        progress.systemClock = { status: event.status, at: event.at };
        schedule();
        return;
      }
      if (event.type === "clock_calibrated") {
        progress.serverClock = { samples: event.samples, offsetMs: event.offsetMs };
        schedule();
        return;
      }
      if (event.type === "prepared") {
        progress.phase = "waiting";
        progress.batchName = event.batchName;
        progress.opensAt = event.opensAt;
        progress.closesAt = event.closesAt ?? null;
        await flush({
          batchName: event.batchName,
          opensAt: event.opensAt,
          closesAt: event.closesAt ?? null,
        });
        return;
      }
      if (event.type === "target_selected") {
        const target = targets.get(event.targetId);
        if (target) {
          const wasSelected = ["selected", "already_selected"].includes(target.status);
          target.status = "selected";
          target.clazzId = event.clazzId;
          target.teacher = event.teacher ?? null;
          target.candidateName = event.label ?? target.candidateName;
          target.reason = null;
          if (!wasSelected) progress.selected += 1;
          progress.phase = progress.selected === progress.total ? "finishing" : "running";
        }
        await flush();
        return;
      }
      if (event.type === "candidate_switch") {
        const target = targets.get(event.targetId);
        if (target) {
          target.status = "switching";
          target.clazzId = event.nextClazzId ?? null;
          target.switches += 1;
          target.reason = event.reason ?? "candidate_unavailable";
          progress.phase = "running";
        }
        await flush();
        return;
      }
      if (event.type === "queue_retry" || event.type === "queue_timeout_retry") {
        const target = targets.get(event.targetId);
        if (target) {
          target.status = "active";
          target.lastKind = event.type;
          target.reason = event.reason;
          schedule();
        }
        return;
      }
      if (event.type === "submit_result") {
        const target = targets.get(event.targetId);
        if (target) {
          const previousKey = `${target.status}:${target.lastKind}:${target.reason}`;
          target.status = event.kind === "queued" ? "queued"
            : event.reason === "not_open" ? "waiting" : "active";
          target.clazzId = event.clazzId;
          target.attempts = Math.max(target.attempts, event.attempt ?? 0);
          target.lastKind = event.kind ?? null;
          target.reason = event.reason ?? null;
          progress.phase = "running";
          const nextKey = `${target.status}:${target.lastKind}:${target.reason}`;
          if (previousKey !== nextKey) schedule();
        }
        return;
      }
      if (event.type === "auth_retry") {
        progress.authenticationIssueAt = Date.now();
        schedule();
        return;
      }
      if (event.type === "keepalive") {
        if (event.ok) {
          progress.lastHeartbeatAt = Date.now();
          schedule();
        }
        return;
      }
      if (event.type === "finished") {
        progress.phase = "finished";
        await flush();
      }
    },
    async applyReport(report) {
      for (const item of report.targets) {
        const target = targets.get(item.id);
        if (!target) continue;
        Object.assign(target, {
          status: item.status,
          clazzId: item.clazzId,
          teacher: item.teacher ?? null,
          attempts: item.attempts,
          switches: item.switches,
          reason: item.reason ?? null,
        });
      }
      progress.selected = report.targets.filter((item) =>
        ["selected", "already_selected"].includes(item.status),
      ).length;
      progress.phase = "finished";
      await flush();
    },
    flush,
  };
}

function eventLogger(targetNames, emit, showHuman) {
  let lastAuthNoticeAt = 0;
  let notOpenLogs = 0;
  return (event) => {
    emit(event);
    if (!showHuman) return;
    if (event.type === "prepared") {
      humanLog(`轮次：${event.batchName}；开课：${formatCampusTime(event.opensAt)}`);
      humanLog(`目标 ${event.targetCount} 门，时钟偏差 ${event.clockOffsetMs} ms`);
    } else if (event.type === "system_clock") {
      if (event.status === "syncing") humanLog("正在同步 Windows 时间，请留意系统授权提示");
      else if (event.status === "ok") humanLog("Windows 时间同步完成");
      else humanLog(`Windows 对时未完成（${event.status}），跳过首门试选`);
    } else if (event.type === "clock_calibrated") {
      humanLog(`开选前校时：${event.samples} 次有效采样，服务器相对本机 ${event.offsetMs} ms`);
    } else if (event.type === "first_course_start") {
      humanLog(`首门试选：${targetNames.get(event.targetId) ?? event.targetId}，最多等待 ${event.windowMs} ms`);
    } else if (event.type === "first_course_release") {
      if (event.selected) humanLog("首门已选中，开始其余课程");
      else if (event.reason === "queued") humanLog("首门已入队，立即启动其余课程，继续等待首门结果");
      else humanLog("首门试选窗口结束，开始其余课程");
    } else if (event.type === "websocket_ready") {
      humanLog(event.opened ? "结果 WebSocket 已连接" : "WebSocket 暂未连接，将靠状态轮询兜底");
    } else if (event.type === "submit_result") {
      const name = targetNames.get(event.targetId) ?? event.targetId;
      if (event.kind === "queued") humanLog(`${name} 已进入选课队列`);
      else if (event.kind === "retry" && event.reason === "not_open") {
        notOpenLogs += 1;
        if (notOpenLogs <= 3 || notOpenLogs % 20 === 0) {
          humanLog(`${name} 服务端尚未开放，继续重试`);
        }
      }
    } else if (event.type === "candidate_switch") {
      humanLog(`${targetNames.get(event.targetId) ?? event.targetId} 切换备选：${event.reason}`);
    } else if (event.type === "target_selected") {
      humanLog(`${targetNames.get(event.targetId) ?? event.targetId} 已选中`);
    } else if (event.type === "auth_retry") {
      const current = Date.now();
      if (current - lastAuthNoticeAt > 5000) {
        lastAuthNoticeAt = current;
        humanLog("登录状态失效，请在已打开的浏览器重新登录，脚本会自动继续");
      }
    } else if (event.type === "keepalive" && event.final) {
      humanLog(event.ok ? "最后一次保活成功，开选前只校时" : "最后一次保活失败，开选前不再刷新，请检查登录");
    } else if (event.type === "keepalive" && !event.ok) {
      humanLog("会话保活未通过，将重新读取凭证");
    } else if (event.type === "finished") {
      humanLog(`运行结束：${event.status}，已选中 ${event.selected}/${event.total}`);
    }
  };
}

function humanPrintAudit(audit) {
  humanLog(`清单检查：${audit.batch.name}`);
  for (const target of audit.targets) {
    const usable = target.candidates.filter(
      (candidate) => candidate.exists && candidate.secretAvailable,
    );
    const primary = target.candidates[0];
    const primaryState = primary?.exists && primary?.secretAvailable ? "可用" : "失效";
    humanLog(
      `优先级 ${String(target.priority).padStart(2)} | ${target.name} | 主选 ${primaryState} | 候选 ${usable.length}/${target.candidates.length}`,
    );
  }
}

function printReport(report) {
  console.log("");
  console.log("课程\t状态\t教学班\t教师\t尝试\t切备选\t确认方式");
  for (const target of report.targets) {
    console.log(
      [
        target.name,
        target.status,
        target.clazzId ?? "-",
        target.teacher || "-",
        target.attempts,
        target.switches,
        target.confirmation ?? "-",
      ].join("\t"),
    );
  }
}

function suppressEvents() {}

// Serialize the plan snapshot taken at startup with imports and priority edits.
async function withPlanLock(action) {
  const lock = await acquireProcessLock(planLockPath, {}, { label: "plan operation" });
  try {
    const runner = await readJson(runtimePath);
    if (runner && processAlive(runner.pid)) {
      throw new CliError("Course selection is running. Priorities are locked.", {
        code: "ALREADY_RUNNING",
        exitCode: 2,
      });
    }
    return await action();
  } finally {
    await lock.release();
  }
}

async function reorderCommand({ revision, order, json }) {
  const plan = await loadPlan(await resolveConfigPath({}));
  if (plan.revision !== revision) {
    throw new CliError("Plan changed. Reload the plan first.", { code: "PLAN_CHANGED" });
  }
  const targets = new Map(plan.parsed.targets.map((target) => [target.id.trim(), target]));
  if (
    !Array.isArray(order) ||
    order.length !== targets.size ||
    new Set(order).size !== targets.size ||
    order.some((id) => !targets.has(id))
  ) {
    throw new CliError("Expected every target ID exactly once", { code: "INVALID_ORDER" });
  }
  plan.parsed.targets = order.map((id, index) => ({
    ...targets.get(id),
    priority: index + 1,
  }));
  await writeJson(activePlanPath, plan.parsed);
  const saved = await loadPlan(activePlanPath);
  if (json) {
    console.log(JSON.stringify({ ok: true, command: "reorder", plan: summarizePlan(saved) }));
  } else humanLog("选课优先级已保存");
}

async function importCommand(options) {
  const plan = await loadPlan(options.planFile);
  await writeJson(activePlanPath, plan.parsed);
  const summary = summarizePlan(plan);
  const result = {
    ok: true,
    command: "import",
    source: options.planFile,
    activePlan: activePlanPath,
    targetCount: summary.targetCount,
    candidateCount: summary.candidateCount,
    plan: summary,
  };
  if (options.json) console.log(JSON.stringify(result));
  else {
    humanLog(`课程计划已导入：${result.targetCount} 门，${result.candidateCount} 个教学班`);
    humanLog(`当前计划：${activePlanPath}；轮次：${summary.batchName}`);
  }
  return { exitCode: 0, result };
}

async function loginCommand(options) {
  const controller = new AbortController();
  let timedOut = false;
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const timer =
    options.timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, options.timeoutMs)
      : null;
  timer?.unref?.();

  try {
    const acquired = await acquireCredentials({
      port: options.port,
      vaultPath: options.credentials,
      launch: options.launch,
      forceBrowser: options.force,
      signal: controller.signal,
      onStatus(event) {
        if (options.jsonLines) {
          console.log(JSON.stringify({ type: "event", ...event }));
        } else if (!options.json) {
          if (event.type === "credential_reused") humanLog("已复用并验证本机凭证");
          else if (event.type === "browser_launched") humanLog("已启动独立浏览器，请完成登录");
          else if (event.type === "browser_connected") humanLog("已连接抓包浏览器，等待登录");
          else if (event.type === "credential_captured") {
            humanLog(`凭证已验证并保存，令牌长度 ${event.tokenLength}`);
          } else if (event.type === "credential_pending") {
            humanLog("已读取浏览器登录状态，等待服务端确认");
          }
        }
      },
    });
    const result = {
      ok: true,
      command: "login",
      source: acquired.source,
      credentialPath: acquired.vault.filePath,
      tokenLength: acquired.credentials.token.length,
      bootstrapBatchPresent: Boolean(acquired.credentials.batchId),
    };
    if (options.json) console.log(JSON.stringify(result));
    else if (options.jsonLines) {
      console.log(JSON.stringify({ type: "result", ...result }));
    }
    else if (!options.jsonLines) humanLog(`凭证就绪：${acquired.vault.filePath}`);
    return result;
  } catch (error) {
    if (timedOut) {
      throw new CliError("Timed out waiting for a valid login", {
        code: "LOGIN_TIMEOUT",
        exitCode: 3,
      });
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

async function checkCommand(options) {
  const configPath = await resolveConfigPath(options);
  const plan = await loadPlan(configPath);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await acquireCredentials({
      port: options.port,
      vaultPath: options.credentials,
      launch: options.launch,
      signal: controller.signal,
      onStatus(event) {
        if (options.json || options.jsonLines) return;
        if (event.type === "credential_reused") humanLog("已复用并验证本机保存的登录凭证");
        else if (event.type === "browser_launched") humanLog("已启动独立浏览器，请完成登录");
        else if (event.type === "credential_captured") humanLog("登录凭证已验证并保存");
      },
    });
    const credentials = new CredentialManager(
      new FileCredentialSource(options.credentials),
    );
    const engine = new SelectionEngine({
      client: new XsxkHttpClient({ credentials }),
      credentials,
      targets: plan.targets,
      clock: new ServerClock(),
      options: plan.options,
    });
    await engine.prepare();
    const audit = await engine.auditTargets({ signal: controller.signal });
    const missingCount = audit.targets.reduce(
      (count, target) =>
        count +
        target.candidates.filter(
          (candidate) => !candidate.exists || !candidate.secretAvailable,
        ).length,
      0,
    );
    const result = {
      ok: missingCount === 0,
      command: "check",
      batch: audit.batch,
      targetCount: audit.targets.length,
      candidateCount: audit.targets.reduce(
        (count, target) => count + target.candidates.length,
        0,
      ),
      missingCount,
      targets: audit.targets,
    };
    if (options.json) console.log(JSON.stringify(result));
    else {
      humanPrintAudit(audit);
      humanLog(missingCount === 0 ? "清单检查通过" : `发现 ${missingCount} 个失效候选`);
    }
    return { exitCode: missingCount === 0 ? 0 : 2, result };
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

function buildChildArguments(options) {
  const child = [
    scriptPath,
    "run",
    "--json-lines",
    "--credentials",
    options.credentials,
    "--port",
    String(options.port),
  ];
  if (options.config) child.push("--config", options.config);
  if (!options.launch) child.push("--no-launch");
  return child;
}

function buildKeepaliveChildArguments(options) {
  const child = [
    scriptPath,
    "keepalive",
    "--json-lines",
    "--credentials",
    options.credentials,
    "--port",
    String(options.port),
    "--interval-ms",
    String(options.intervalMs),
  ];
  if (!options.launch) child.push("--no-launch");
  return child;
}

async function waitForDetachedState({
  child,
  exited,
  statePath,
  logPath,
  command,
}) {
  let state = null;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await delay(100);
    state = await readJson(statePath);
    if (state?.pid === child.pid || exited()) break;
  }
  if (state?.pid === child.pid && !exited()) {
    await delay(100);
  }
  if (!state || state.pid !== child.pid) {
    const tail = await readFile(logPath, "utf8").catch(() => "");
    throw new CliError(
      exited()
        ? `${command} exited before starting${tail ? `: ${tail.trim().split("\n").at(-1)}` : ""}`
        : `${command} started but did not publish its state`,
      {
        code: exited() ? "DAEMON_EXITED" : "DAEMON_STATE_MISSING",
        exitCode: 2,
      },
    );
  }
  if (exited() || !processAlive(child.pid)) {
    const tail = await readFile(logPath, "utf8").catch(() => "");
    throw new CliError(
      `${command} exited during startup${tail ? `: ${tail.trim().split("\n").at(-1)}` : ""}`,
      { code: "DAEMON_EXITED", exitCode: 2 },
    );
  }
  state = (await readJson(statePath)) ?? state;
  return state;
}

async function detachedRun(options) {
  const configPath = await resolveConfigPath(options);
  const plan = await loadPlan(configPath);
  const existing = await readJson(runtimePath);
  if (existing && processAlive(existing.pid)) {
    throw new CliError(`Another runner is active (PID ${existing.pid})`, {
      code: "ALREADY_RUNNING",
      exitCode: 2,
    });
  }
  const tookOverKeepalive = await stopProcessAt(heartbeatStatePath);
  await mkdir(stateDirectory, { recursive: true });
  const logHandle = await open(runnerLogPath, "w");
  let exited = false;
  const child = spawn(process.execPath, buildChildArguments(options), {
    detached: true,
    stdio: ["ignore", logHandle.fd, logHandle.fd],
    windowsHide: true,
    env: { ...process.env, XSXK_DETACHED_CHILD: "1" },
  });
  await logHandle.close();
  child.once("exit", () => {
    exited = true;
  });
  child.unref();

  const state = await waitForDetachedState({
    child,
    exited: () => exited,
    statePath: runtimePath,
    logPath: runnerLogPath,
    command: "Runner",
  });
  return {
    ok: true,
    command: "run",
    detached: true,
    pid: child.pid,
    status: state.status,
    batchName: state.plan?.batchName ?? plan.options.batchName ?? null,
    tookOverKeepalive: tookOverKeepalive.stopped,
    logPath: runnerLogPath,
    statePath: runtimePath,
  };
}

async function runCommand(options) {
  if (options.detach) {
    const result = await detachedRun(options);
    if (options.json) console.log(JSON.stringify(result));
    else {
      humanLog(`后台选课已启动，PID ${result.pid}`);
      if (result.tookOverKeepalive) humanLog("已接管独立保活进程");
      humanLog(`日志：${result.logPath}`);
    }
    return { exitCode: 0, result };
  }

  const { plan, runtime } = await withPlanLock(async () => {
    const configPath = await resolveConfigPath(options);
    const plan = await loadPlan(configPath);
    const runtime = await acquireProcessLock(runtimePath, {
      command: "run",
      config: configPath,
      port: options.port,
      logPath: runnerLogPath,
      plan: summarizePlan(plan),
      progress: initialRunProgress(plan),
    }, { label: "runner" });
    return { plan, runtime };
  });
  await stopProcessAt(heartbeatStatePath);
  const mainController = new AbortController();
  const stop = () => mainController.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const targetNames = new Map(plan.targets.map((target) => [target.id, target.name]));
  const emit = options.jsonLines
    ? (event) => console.log(JSON.stringify({ type: "event", ...event }))
    : suppressEvents;
  const showHuman = !options.json && !options.jsonLines;
  const logger = eventLogger(targetNames, emit, showHuman);
  const monitor = createRunMonitor(runtime, plan);
  const reportLogger = (event) => {
    logger(event);
    monitor.handle(event).catch(() => {});
  };
  let watcherController = null;
  let watcher = null;

  try {
    const acquired = await acquireCredentials({
      port: options.port,
      vaultPath: options.credentials,
      launch: options.launch,
      signal: mainController.signal,
      onStatus(event) {
        if (options.jsonLines) {
          console.log(JSON.stringify({ type: "event", ...event }));
        } else if (!options.json) {
          if (event.type === "credential_reused") humanLog("已复用并验证本机凭证");
          else if (event.type === "browser_launched") humanLog("已启动独立浏览器，请完成登录");
          else if (event.type === "credential_captured") humanLog("凭证已验证并保存");
        }
      },
    });
    const credentials = new CredentialManager(
      new FileCredentialSource(options.credentials),
    );
    const engine = new SelectionEngine({
      client: new XsxkHttpClient({ credentials }),
      credentials,
      targets: plan.targets,
      clock: new ServerClock(),
      options: plan.options,
      logger: reportLogger,
    });

    if (options.launch) await ensureCaptureBrowser({ port: options.port });
    watcherController = new AbortController();
    const relayAbort = () => watcherController.abort();
    mainController.signal.addEventListener("abort", relayAbort, { once: true });
    watcher = watchBrowserCredentials({
      port: options.port,
      vault: acquired.vault,
      initialFingerprint: acquired.fingerprint,
      pauseVerification: () => engine.timeOnlyBeforeOpen,
      signal: watcherController.signal,
      onStatus(event) {
        if (event.type === "credential_updated") {
          if (options.jsonLines) {
            console.log(JSON.stringify({ type: "event", ...event }));
          } else if (!options.json) {
            humanLog("检测到新的浏览器登录凭证，已自动更新");
          }
        }
      },
    }).catch(() => {});

    await runtime.update({ status: "running", pid: process.pid });
    let report;
    try {
      report = await engine.run({ signal: mainController.signal });
    } catch (error) {
      await runtime
        .update({
          status: "failed",
          finishedAt: new Date().toISOString(),
          errorCode: error?.kind ?? error?.code ?? error?.name ?? "ERROR",
        })
        .catch(() => {});
      throw error;
    } finally {
      watcherController.abort();
      mainController.signal.removeEventListener("abort", relayAbort);
      await watcher;
    }
    const storedReport = { savedAt: new Date().toISOString(), report };
    await monitor.applyReport(report);
    await writeJson(lastReportPath, storedReport);
    await runtime.update({
      status: report.status,
      finishedAt: storedReport.savedAt,
    });
    await monitor.flush();
    if (options.json) console.log(JSON.stringify({ ok: report.status === "completed", command: "run", report }));
    else if (options.jsonLines) console.log(JSON.stringify({ type: "report", report }));
    else printReport(report);
    const exitCode =
      report.status === "completed" ? 0 : report.status === "aborted" ? 130 : 2;
    return { exitCode, result: { report } };
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await runtime.release();
  }
}

function logKeepaliveEvent(options, event) {
  if (options.jsonLines) {
    console.log(JSON.stringify({ type: "event", ...event }));
  } else if (!options.json) {
    if (event.type === "credential_reused") {
      humanLog("保活已复用并验证本机凭证");
    } else if (event.type === "browser_launched") {
      humanLog("已启动独立浏览器，请完成登录");
    } else if (event.type === "browser_connected") {
      humanLog("已连接抓包浏览器，等待登录");
    } else if (event.type === "credential_captured") {
      humanLog("登录凭证已验证并保存");
    } else if (event.type === "credential_updated") {
      humanLog("检测到新的浏览器登录凭证，已自动更新");
    } else if (event.type === "heartbeat") {
      if (event.ok) {
        humanLog(`心跳成功，已选中 ${event.selectedCount ?? "?"} 门`);
      } else if (event.error === "authentication_required") {
        humanLog("心跳提示登录已失效，等待浏览器重新登录");
      } else {
        humanLog(`心跳失败：${event.error}`);
      }
    }
  }
}

async function keepaliveOnce(options) {
  const acquired = await acquireCredentials({
    port: options.port,
    vaultPath: options.credentials,
    launch: options.launch,
    onStatus(event) {
      if (!options.json) logKeepaliveEvent(options, event);
    },
  });
  const credentials = new CredentialManager(
    new FileCredentialSource(options.credentials),
  );
  const client = new XsxkHttpClient({ credentials });
  const response = await client.postForm("/elective/select", {});
  const ok = responseSucceeded(response);
  const result = {
    ok,
    command: "keepalive",
    once: true,
    checkedAt: new Date().toISOString(),
    source: acquired.source,
    httpStatus: response.httpStatus,
    code: response.code,
    authenticated: !responseRequiresLogin(response),
  };
  if (options.json) console.log(JSON.stringify(result));
  else if (options.jsonLines) {
    console.log(JSON.stringify({ type: "result", ...result }));
  }
  else {
    humanLog(ok ? "心跳成功，登录状态有效" : `心跳未通过，业务码 ${response.code}`);
  }
  return { exitCode: ok ? 0 : 2, result };
}

async function detachedKeepalive(options) {
  const existingRun = await readJson(runtimePath);
  if (existingRun && processAlive(existingRun.pid)) {
    throw new CliError("The course runner is active and already keeps the session alive", {
      code: "RUNNER_ACTIVE",
      exitCode: 2,
    });
  }
  const existingHeartbeat = await readJson(heartbeatStatePath);
  if (existingHeartbeat && processAlive(existingHeartbeat.pid)) {
    throw new CliError(`Another keepalive is active (PID ${existingHeartbeat.pid})`, {
      code: "ALREADY_RUNNING",
      exitCode: 2,
    });
  }
  await rm(heartbeatStatePath, { force: true }).catch(() => {});
  await mkdir(stateDirectory, { recursive: true });
  const logHandle = await open(heartbeatLogPath, "w");
  let exited = false;
  const child = spawn(
    process.execPath,
    buildKeepaliveChildArguments(options),
    {
      detached: true,
      stdio: ["ignore", logHandle.fd, logHandle.fd],
      windowsHide: true,
      env: { ...process.env, XSXK_DETACHED_CHILD: "1" },
    },
  );
  await logHandle.close();
  child.once("exit", () => {
    exited = true;
  });
  child.unref();

  const state = await waitForDetachedState({
    child,
    exited: () => exited,
    statePath: heartbeatStatePath,
    logPath: heartbeatLogPath,
    command: "Keepalive",
  });
  return {
    ok: true,
    command: "keepalive",
    detached: true,
    pid: child.pid,
    intervalMs: options.intervalMs,
    status: state.status,
    logPath: heartbeatLogPath,
    statePath: heartbeatStatePath,
  };
}

async function keepaliveCommand(options) {
  if (options.once) return keepaliveOnce(options);
  if (options.detach) {
    const result = await detachedKeepalive(options);
    if (options.json) console.log(JSON.stringify(result));
    else {
      humanLog(`后台保活已启动，PID ${result.pid}，每 ${result.intervalMs} ms 一次`);
      humanLog(`日志：${result.logPath}`);
    }
    return { exitCode: 0, result };
  }

  const activeRun = await readJson(runtimePath);
  if (activeRun && processAlive(activeRun.pid)) {
    throw new CliError("The course runner is active and already keeps the session alive", {
      code: "RUNNER_ACTIVE",
      exitCode: 2,
    });
  }
  const state = await acquireProcessLock(
    heartbeatStatePath,
    {
      command: "keepalive",
      port: options.port,
      intervalMs: options.intervalMs,
      logPath: heartbeatLogPath,
    },
    { label: "keepalive" },
  );
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let watcherController = null;
  let watcher = null;
  let heartbeats = 0;
  let failures = 0;
  let lastCode = null;
  let lastError = null;
  let lastOkAt = null;
  let lastAttemptAt = null;
  let selectedCount = null;

  try {
    const race = await readJson(runtimePath);
    if (race && processAlive(race.pid)) {
      throw new CliError("The course runner started first and owns keepalive", {
        code: "RUNNER_ACTIVE",
        exitCode: 2,
      });
    }
    const acquired = await acquireCredentials({
      port: options.port,
      vaultPath: options.credentials,
      launch: options.launch,
      signal: controller.signal,
      onStatus(event) {
        logKeepaliveEvent(options, event);
      },
    });
    const credentials = new CredentialManager(
      new FileCredentialSource(options.credentials),
    );
    const client = new XsxkHttpClient({ credentials });
    watcherController = new AbortController();
    const relayAbort = () => watcherController.abort();
    controller.signal.addEventListener("abort", relayAbort, { once: true });
    if (controller.signal.aborted) relayAbort();
    watcher = watchBrowserCredentials({
      port: options.port,
      vault: acquired.vault,
      initialFingerprint: acquired.fingerprint,
      signal: watcherController.signal,
      onStatus(event) {
        logKeepaliveEvent(options, event);
      },
    }).catch(() => {});
    await state.update({
      status: "running",
      lastOkAt,
      lastAttemptAt,
      lastCode,
      lastError,
      heartbeats,
      failures,
      selectedCount,
    });

    let forceRefresh = false;
    while (!controller.signal.aborted) {
      lastAttemptAt = new Date().toISOString();
      let ok = false;
      let status = "running";
      try {
        const response = await client.postForm(
          "/elective/select",
          {},
          { signal: controller.signal, forceRefresh },
        );
        forceRefresh = false;
        lastCode = response.code;
        if (responseRequiresLogin(response)) {
          failures += 1;
          lastError = "authentication_required";
          forceRefresh = true;
          status = "reauthenticating";
        } else if (responseSucceeded(response)) {
          heartbeats += 1;
          ok = true;
          lastOkAt = new Date().toISOString();
          lastError = null;
          selectedCount = extractSelectedIds(response.data).size;
        } else {
          failures += 1;
          lastError = `business_code_${response.code ?? "unknown"}`;
          status = "degraded";
        }
      } catch (error) {
        if (controller.signal.aborted || error?.name === "AbortError") break;
        failures += 1;
        lastError = error?.code ?? "network_error";
        forceRefresh = true;
        status = "degraded";
      }
      await state.update({
        status,
        lastAttemptAt,
        lastOkAt,
        lastCode,
        lastError,
        heartbeats,
        failures,
        selectedCount,
        intervalMs: options.intervalMs,
      });
      logKeepaliveEvent(options, {
        type: "heartbeat",
        ok,
        code: lastCode,
        error: lastError,
        heartbeats,
        failures,
        selectedCount,
        at: lastAttemptAt,
      });
      await delay(options.intervalMs, controller.signal);
    }

    return {
      exitCode: 0,
      result: {
        ok: true,
        command: "keepalive",
        stopped: true,
        heartbeats,
        failures,
        lastOkAt,
      },
    };
  } catch (error) {
    if (controller.signal.aborted && error?.name === "AbortError") {
      return {
        exitCode: 0,
        result: {
          ok: true,
          command: "keepalive",
          stopped: true,
          heartbeats,
          failures,
          lastOkAt,
        },
      };
    }
    throw error;
  } finally {
    controller.abort();
    if (watcherController) watcherController.abort();
    await watcher;
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await state.release();
  }
}

async function statusCommand(options) {
  const runtime = await readJson(runtimePath);
  const running = Boolean(runtime && processAlive(runtime.pid));
  const heartbeat = await readJson(heartbeatStatePath);
  const heartbeatActive = Boolean(heartbeat && processAlive(heartbeat.pid));
  const savedReport = await readJson(lastReportPath);
  const configPath = await resolveConfigPath(options);
  let plan = null;
  let planError = null;
  try {
    const loaded = await loadPlan(configPath);
    plan = {
      path: configPath,
      imported: path.resolve(configPath) === path.resolve(activePlanPath),
      ...summarizePlan(loaded),
    };
  } catch (error) {
    planError = {
      code: error?.code ?? error?.name ?? "INVALID_PLAN",
      message: error?.message ?? "Could not read the current plan",
    };
  }

  let service = {
    checked: false,
    reachable: null,
    checkedAt: null,
  };
  let authenticated = null;
  let authenticationStage = null;
  let credentialPresent = false;
  if (!options.offline) {
    service = { checked: true, ...(await probeService()) };
    try {
      const stored = JSON.parse(await readFile(options.credentials, "utf8"));
      credentialPresent = Boolean(stored?.token && stored?.batchId);
      if (!credentialPresent) {
        authenticated = false;
        authenticationStage = "invalid_file";
      } else if (!service.reachable) {
        authenticated = null;
        authenticationStage = "service_unreachable";
      } else {
        try {
          const verification = await verifyBrowserCredentials(stored);
          authenticated = verification.valid;
          authenticationStage = verification.valid
            ? "valid"
            : verification.stage ?? "rejected";
        } catch (error) {
          authenticated = false;
          authenticationStage =
            error?.code === "ETIMEDOUT" || error?.code === "ENETWORK"
              ? "service_unreachable"
              : "verification_failed";
        }
      }
    } catch {
      authenticated = false;
      authenticationStage = "missing";
    }
  }
  const report = savedReport?.report;
  const heartbeatAgeMs =
    heartbeatActive && heartbeat.lastOkAt
      ? Math.max(0, Date.now() - Date.parse(heartbeat.lastOkAt))
      : null;
  const heartbeatStaleAfterMs = heartbeatActive
    ? Math.max(15000, Number(heartbeat.intervalMs ?? options.intervalMs) * 3)
    : null;
  const heartbeatHealthy =
    heartbeatActive &&
    heartbeatAgeMs != null &&
    heartbeatAgeMs <= heartbeatStaleAfterMs;
  const result = {
    ok: true,
    command: "status",
    checkedAt: new Date().toISOString(),
    service,
    running,
    process: running
      ? {
          pid: runtime.pid,
          plan: runtime.plan ?? null,
          status: runtime.status,
          startedAt: runtime.startedAt,
          batchName: runtime.batchName ?? null,
          opensAt: runtime.opensAt ?? null,
          progress: runtime.progress ?? null,
          logPath: runnerLogPath,
        }
      : null,
    staleRuntimeFile: Boolean(runtime && !running),
    keepalive: {
      active: heartbeatActive,
      healthy: heartbeatHealthy,
      pid: heartbeatActive ? heartbeat.pid : null,
      status: heartbeatActive ? heartbeat.status : null,
      intervalMs: heartbeatActive ? heartbeat.intervalMs ?? null : null,
      startedAt: heartbeatActive ? heartbeat.startedAt ?? null : null,
      lastAttemptAt: heartbeatActive ? heartbeat.lastAttemptAt ?? null : null,
      lastOkAt: heartbeatActive ? heartbeat.lastOkAt ?? null : null,
      ageMs: heartbeatAgeMs,
      heartbeats: heartbeatActive ? heartbeat.heartbeats ?? 0 : 0,
      failures: heartbeatActive ? heartbeat.failures ?? 0 : 0,
      lastCode: heartbeatActive ? heartbeat.lastCode ?? null : null,
      lastError: heartbeatActive ? heartbeat.lastError ?? null : null,
      selectedCount: heartbeatActive ? heartbeat.selectedCount ?? null : null,
      staleKeepaliveFile: Boolean(heartbeat && !heartbeatActive),
      logPath: heartbeatLogPath,
    },
    credential: {
      authenticated,
      stage: authenticationStage,
      present: credentialPresent,
      path: options.credentials,
    },
    plan,
    planError,
    lastReport: report
      ? {
          savedAt: savedReport.savedAt,
          status: report.status,
          selected: report.targets.filter((item) =>
            ["selected", "already_selected"].includes(item.status),
          ).length,
          total: report.targets.length,
        }
      : null,
  };
  if (options.json) console.log(JSON.stringify(result));
  else {
    humanLog(`运行状态：${running ? `运行中，PID ${runtime.pid}` : "未运行"}`);
    if (!options.offline) {
      humanLog(`服务连通：${service.reachable ? "正常" : "不可达"}`);
      humanLog(
        `凭证状态：${
          authenticated === true
            ? "有效"
            : authenticated === null
              ? "暂时无法确认"
              : `需要登录（${authenticationStage}）`
        }`,
      );
    }
    humanLog(
      `独立保活：${heartbeatActive ? `${heartbeatHealthy ? "正常" : "异常"}，PID ${heartbeat.pid}` : "未运行"}`,
    );
    if (plan) {
      humanLog(`当前计划：${plan.batchName}，${plan.targetCount} 门课`);
    } else if (planError) {
      humanLog(`当前计划不可用：${planError.message}`);
    }
    if (running && runtime.progress) {
      humanLog(
        `抢课进度：${runtime.progress.selected}/${runtime.progress.total}，阶段 ${runtime.progress.phase}`,
      );
    }
    if (result.lastReport) {
      humanLog(`上次结果：${result.lastReport.status}，${result.lastReport.selected}/${result.lastReport.total}`);
    }
  }
  return { exitCode: 0, result };
}

async function reportCommand(options) {
  const saved = await readJson(lastReportPath);
  if (!saved) {
    throw new CliError("No finished run report is available", {
      code: "NO_REPORT",
      exitCode: 2,
    });
  }
  if (options.json) console.log(JSON.stringify({ ok: true, command: "report", ...saved }));
  else printReport(saved.report);
  return { exitCode: 0, result: saved };
}

async function stopCommand(options) {
  const targets =
    options.stopTarget === "all"
      ? [
          { name: "run", path: runtimePath },
          { name: "keepalive", path: heartbeatStatePath },
        ]
      : [
          {
            name: options.stopTarget,
            path:
              options.stopTarget === "run"
                ? runtimePath
                : heartbeatStatePath,
          },
        ];
  const processes = [];
  for (const target of targets) {
    const stopped = await stopProcessAt(target.path);
    processes.push({ name: target.name, ...stopped });
  }
  const stoppedProcesses = processes.filter((item) => item.stopped);
  const result = {
    ok: true,
    command: "stop",
    target: options.stopTarget,
    stopped: stoppedProcesses.length > 0,
    stoppedCount: stoppedProcesses.length,
    processes,
  };
  if (options.json) console.log(JSON.stringify(result));
  else if (result.stopped) {
    for (const item of stoppedProcesses) {
      humanLog(`已停止 ${item.name === "run" ? "选课" : "保活"}进程 PID ${item.pid}`);
    }
  } else humanLog("当前没有需要停止的后台进程");
  return { exitCode: 0, result };
}

function helpText() {
  return `xsxk - 东南大学选课命令行工具

用法:
  xsxk import FILE [--json]
  验证课程计划并设为当前计划
  xsxk reorder REVISION ORDER_JSON [--json]
  按目标 ID 数组保存当前计划的优先级，选课期间锁定
  xsxk login [--force] [--timeout-ms N] [--json]
  复用有效凭证，或从抓包浏览器读取新登录凭证
  xsxk status [--offline] [--json]
  检查服务、登录、计划、主进程、独立保活和最近结果
  xsxk keepalive [--detach] [--interval-ms N] [--json]
  保持登录活跃；--once 只测一次
  xsxk check [--config FILE] [--json]
  只读核对当前轮次、开课时间及所有主备教学班
  xsxk run [--detach] [--config FILE] [--json-lines]
  开始抢课；启动时会接管独立保活进程
  xsxk report [--json]
  输出最近一次完整结果
  xsxk stop [run|keepalive|all] [--json]
  停止指定后台进程，默认 all

通用选项:
  --config FILE      指定课程计划，否则使用已导入计划或推荐计划
  --credentials FILE 凭证文件，默认 %TEMP%/xsxk-credentials.json
  --port N           浏览器调试端口，默认 9222
  --no-launch        不自动启动浏览器
  --detach           在后台启动 run 或 keepalive
  --interval-ms N    独立保活间隔，默认 60000
  --json             输出单个 JSON 对象
  --json-lines       run/login/keepalive 时逐行输出 JSON 事件
`;
}

export async function runCli(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArguments(argv);
    const { command, options } = parsed;
    if (command === "help") {
      console.log(helpText());
      return 0;
    }
    if (command === "import") {
      await withPlanLock(() => importCommand(options));
      return 0;
    }
    if (command === "reorder") {
      await withPlanLock(() => reorderCommand(options));
      return 0;
    }
    if (command === "login") {
      await loginCommand(options);
      return 0;
    }
    if (command === "keepalive") {
      return (await keepaliveCommand(options)).exitCode;
    }
    if (command === "check") return (await checkCommand(options)).exitCode;
    if (command === "run") return (await runCommand(options)).exitCode;
    if (command === "status") return (await statusCommand(options)).exitCode;
    if (command === "report") return (await reportCommand(options)).exitCode;
    if (command === "stop") return (await stopCommand(options)).exitCode;
    return 1;
  } catch (error) {
    const json = parsed?.options.json || argv.includes("--json") || argv.includes("--json-lines");
    const payload = {
      ok: false,
      code: error?.code ?? (error?.name === "AbortError" ? "ABORTED" : "ERROR"),
      message: error?.message ?? "Unknown error",
    };
    if (json) console.error(JSON.stringify(payload));
    else console.error(payload.message);
    if (error?.name === "AbortError") return 130;
    return Number.isInteger(error?.exitCode) ? error.exitCode : 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  process.exitCode = await runCli();
}
