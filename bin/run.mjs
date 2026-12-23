#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ensureCaptureBrowser } from "../src/browser-capture.mjs";
import { normalizeOptions, normalizeTargets } from "../src/config.mjs";
import {
  CredentialManager,
  FileCredentialSource,
  SelectionEngine,
  ServerClock,
  XsxkHttpClient,
  acquireCredentials,
  watchBrowserCredentials,
  DEFAULT_CREDENTIAL_PATH,
} from "../src/index.mjs";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const defaultConfigPath = path.join(projectRoot, "config", "recommended.json");

function timestamp() {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

function log(message) {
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
  const result = {
    config: defaultConfigPath,
    credentials: DEFAULT_CREDENTIAL_PATH,
    port: 9222,
    execute: false,
    launch: true,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--execute") result.execute = true;
    else if (argument === "--no-launch") result.launch = false;
    else if (argument === "--config") result.config = path.resolve(argv[++index]);
    else if (argument === "--credentials") {
      result.credentials = path.resolve(argv[++index]);
    } else if (argument === "--port") result.port = Number(argv[++index]);
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (!Number.isFinite(result.port) || result.port < 0) {
    throw new TypeError("port must be a non-negative number");
  }
  return result;
}

async function loadPlan(configPath) {
  const parsed = JSON.parse(await readFile(configPath, "utf8"));
  const targets = normalizeTargets(parsed.targets);
  const options = normalizeOptions(parsed.options ?? {});
  if (!options.batchName && !options.batchSelector) {
    throw new Error("The plan must define options.batchName or options.batchSelector");
  }
  return { targets, options };
}

function createEventLogger(targetNames) {
  let lastAuthNoticeAt = 0;
  let notOpenLogs = 0;
  return (event) => {
    if (event.type === "prepared") {
      log(`轮次：${event.batchName}；开课：${formatCampusTime(event.opensAt)}`);
      log(`目标 ${event.targetCount} 门，时钟偏差 ${event.clockOffsetMs} ms`);
      return;
    }
    if (event.type === "system_clock") {
      log(`Windows 对时状态：${event.status}`);
      return;
    }
    if (event.type === "websocket_ready") {
      log(event.opened ? "结果 WebSocket 已连接" : "WebSocket 暂未连接，将靠状态轮询兜底");
      return;
    }
    if (event.type === "submit_result") {
      const name = targetNames.get(event.targetId) ?? event.targetId;
      if (event.kind === "queued") {
        log(`${name} 已进入选课队列`);
      } else if (event.kind === "retry" && event.reason === "not_open") {
        notOpenLogs += 1;
        if (notOpenLogs <= 3 || notOpenLogs % 20 === 0) {
          log(`${name} 服务端尚未开放，继续重试`);
        }
      }
      return;
    }
    if (event.type === "candidate_switch") {
      log(`${targetNames.get(event.targetId) ?? event.targetId} 切换备选：${event.reason}`);
      return;
    }
    if (event.type === "target_selected") {
      log(`${targetNames.get(event.targetId) ?? event.targetId} 已选中`);
      return;
    }
    if (event.type === "auth_retry") {
      const current = Date.now();
      if (current - lastAuthNoticeAt > 5000) {
        lastAuthNoticeAt = current;
        log("登录状态失效，请在已打开的浏览器窗口重新登录，脚本会自动继续");
      }
      return;
    }
    if (event.type === "keepalive" && !event.ok) {
      log("会话保活未通过，将重新读取凭证");
      return;
    }
    if (event.type === "finished") {
      log(`运行结束：${event.status}，已选中 ${event.selected}/${event.total}`);
    }
  };
}

function printAudit(audit) {
  log(`清单检查：${audit.batch.name}`);
  let missing = 0;
  for (const target of audit.targets) {
    const usable = target.candidates.filter(
      (candidate) => candidate.exists && candidate.secretAvailable,
    );
    missing += target.candidates.filter(
      (candidate) => !candidate.exists || !candidate.secretAvailable,
    ).length;
    const primary = target.candidates[0];
    const primaryState = primary?.exists && primary?.secretAvailable ? "可用" : "失效";
    log(
      `优先级 ${String(target.priority).padStart(2)} | ${target.name} | 主选 ${primaryState} | 候选 ${usable.length}/${target.candidates.length}`,
    );
  }
  return missing;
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

export async function runApplication(argv = process.argv.slice(2)) {
  const arguments_ = parseArguments(argv);
  const plan = await loadPlan(arguments_.config);
  const targetNames = new Map(plan.targets.map((target) => [target.id, target.name]));
  const mainController = new AbortController();
  const stop = () => mainController.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    const acquired = await acquireCredentials({
      port: arguments_.port,
      vaultPath: arguments_.credentials,
      launch: arguments_.launch,
      signal: mainController.signal,
      onStatus(event) {
        if (event.type === "credential_reused") {
          log("已复用并验证本机保存的登录凭证");
        } else if (event.type === "browser_launched") {
          log("已启动独立浏览器，请在窗口中完成登录");
        } else if (event.type === "browser_connected") {
          log("已连接抓包浏览器，等待有效登录状态");
        } else if (event.type === "credential_captured") {
          log(`登录凭证已验证并保存，令牌长度 ${event.tokenLength}`);
        } else if (event.type === "credential_pending") {
          log("已读取浏览器登录状态，等待服务端确认");
        }
      },
    });

    const credentialManager = new CredentialManager(
      new FileCredentialSource(arguments_.credentials),
    );
    const client = new XsxkHttpClient({ credentials: credentialManager });
    const engine = new SelectionEngine({
      client,
      credentials: credentialManager,
      targets: plan.targets,
      clock: new ServerClock(),
      options: plan.options,
      logger: createEventLogger(targetNames),
    });

    if (!arguments_.execute) {
      await engine.prepare();
      const audit = await engine.auditTargets({ signal: mainController.signal });
      const missing = printAudit(audit);
      log("检查完成；加 --execute 后才会真正提交选课");
      return missing > 0 ? 2 : 0;
    }

    if (arguments_.launch) {
      const browser = await ensureCaptureBrowser({ port: arguments_.port });
      if (browser.launched) log("已为自动重新登录启动独立浏览器");
    }
    const watcherController = new AbortController();
    const relayAbort = () => watcherController.abort();
    mainController.signal.addEventListener("abort", relayAbort, { once: true });
    const watcher = watchBrowserCredentials({
      port: arguments_.port,
      vault: acquired.vault,
      pauseVerification: () => engine.timeOnlyBeforeOpen,
      initialFingerprint: acquired.fingerprint,
      signal: watcherController.signal,
      onStatus(event) {
        if (event.type === "credential_updated") {
          log("检测到新的浏览器登录凭证，已自动更新");
        }
      },
    }).catch(() => {});

    let report;
    try {
      report = await engine.run({ signal: mainController.signal });
    } finally {
      watcherController.abort();
      mainController.signal.removeEventListener("abort", relayAbort);
      await watcher;
    }
    printReport(report);
    if (report.status === "completed") return 0;
    if (report.status === "aborted") return 130;
    return 2;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    process.exitCode = await runApplication();
  } catch (error) {
    if (error?.name === "AbortError") process.exitCode = 130;
    else {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
