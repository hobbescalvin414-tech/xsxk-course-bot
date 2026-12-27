#!/usr/bin/env node
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { CredentialManager, FileCredentialSource } from "../src/credentials.mjs";
import { XsxkHttpClient } from "../src/http-client.mjs";
import { DEFAULT_CREDENTIAL_PATH } from "../src/session.mjs";
import {
  SchoolCourseLookup, normalizeCourseTarget, publicCourse, courseAvailability,
} from "../src/course-operations.mjs";

import { createWatchSimulation, simulateCourseTimeline } from "../src/course-simulation.mjs";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const html = await readFile(new URL("../web/course-tools.html", import.meta.url));
const school = process.argv.includes("--school");
const portIndex = process.argv.indexOf("--port");
const port = portIndex < 0 ? 8765 : Number(process.argv[portIndex + 1]);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("端口无效");

function demoCourse(target, lab = false) {
  return {
    ...target, clazzId: lab ? "DEMO-LAB-01" : target.clazzId,
    courseName: lab ? "模拟实验班" : "模拟理论课",
    teacher: "模拟教师", capacity: 12, selectedCount: 8,
    full: false, conflict: false, restricted: false, unavailable: false,
    alreadySelected: false, secretVal: "", hasTest: !lab,
    testTeachingClassId: null,
  };
}

function serviceFor(campus) {
  if (!school) {
    return {
      async connect() { return { name: "模拟轮次" }; },
      async calibrate() { return { offsetMs: 0, roundTripMs: 0, samples: 3, serverTime: Date.now() }; },
      async findTarget(target) { return { ...demoCourse(target), secretVal: "demo" }; },
      async selected() { return new Map(); },
      async labs(target) { return [demoCourse(target, true)]; },
    };
  }
  const credentials = new CredentialManager(new FileCredentialSource(DEFAULT_CREDENTIAL_PATH));
  return new SchoolCourseLookup({
    client: new XsxkHttpClient({ credentials }), credentials, campus,
  });
}

function targetsFrom(input) {
  if (!Array.isArray(input) || !input.length) throw new Error("请输入至少一个教学班");
  const targets = input.map(normalizeCourseTarget);
  if (new Set(targets.map(target => target.clazzId)).size !== targets.length) {
    throw new Error("教学班编号重复");
  }
  return targets;
}

async function originalStatus() {
  const { stdout } = await execute(process.execPath,
    ["bin/xsxk.mjs", "status", "--offline", "--json"], { cwd: root, timeout: 5000 });
  const state = JSON.parse(stdout);
  return {
    running: state.running, phase: state.process?.progress?.phase ?? null,
    plan: state.plan && { batch: state.plan.batchName, targets: state.plan.targetCount,
      candidates: state.plan.candidateCount, imported: state.plan.imported },
  };
}

async function readBody(req) {
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
    throw new Error("请求格式无效");
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 65536) throw new Error("请求内容过大");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(value));
}

let monitorSession = null;
let monitorTimer = null;

function clearMonitorTimer() {
  if (monitorTimer !== null) clearInterval(monitorTimer);
  monitorTimer = null;
}

function advanceMonitor() {
  if (!monitorSession) return { status: "idle" };
  const snapshot = monitorSession.advanceTo(monitorSession.snapshot().elapsedMs + 100);
  if (snapshot.status === "stopped") clearMonitorTimer();
  return snapshot;
}

function startMonitor(body) {
  if (monitorSession && monitorSession.snapshot().status !== "stopped") {
    throw new Error("已有持续虚拟监控任务，请先停止");
  }
  clearMonitorTimer();
  monitorSession = createWatchSimulation(body);
  const snapshot = monitorSession.advanceTo(0);
  monitorTimer = setInterval(advanceMonitor, 100);
  return snapshot;
}

function stopMonitor() {
  if (!monitorSession) return { status: "idle" };
  const snapshot = monitorSession.stop();
  if (snapshot.status === "stopped") clearMonitorTimer();
  return snapshot;
}

const server = createServer(async (req, res) => {
  const host = "127.0.0.1:" + port;
  if (req.headers.host !== host || (req.method === "POST" &&
      req.headers.origin !== "http://" + host)) {
    json(res, 403, { error: "仅支持本机页面访问" });
    return;
  }
  try {
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
      return;
    }
    if (req.method === "GET" && req.url === "/api/status") {
      json(res, 200, { school });
      return;
    }
    if (req.method === "GET" && req.url === "/api/simulate/watch/status") {
      json(res, 200, monitorSession?.snapshot() ?? { status: "idle" });
      return;
    }
    if (req.method === "GET" && req.url === "/api/original") {
      json(res, 200, await originalStatus());
      return;
    }
    if (req.method !== "POST" ||
        !["/api/clock", "/api/preview", "/api/labs", "/api/simulate", "/api/simulate/watch/start", "/api/simulate/watch/stop"].includes(req.url)) {
      json(res, 404, { error: "未知操作" });
      return;
    }
    const body = await readBody(req);
    if (req.url === "/api/simulate/watch/start") {
      json(res, 200, startMonitor(body));
      return;
    }
    if (req.url === "/api/simulate/watch/stop") {
      json(res, 200, stopMonitor());
      return;
    }
    if (req.url === "/api/simulate") {
      json(res, 200, simulateCourseTimeline(body));
      return;
    }
    if (school && (await originalStatus()).running) {
      throw new Error("已有选课任务正在运行，请在任务结束后查询");
    }
    const service = serviceFor(body.campus);
    const batch = await service.connect();
    if (req.url === "/api/clock") {
      json(res, 200, { batch, clock: await service.calibrate() });
      return;
    }
    const targets = targetsFrom(body.targets);
    if (req.url === "/api/labs") {
      if (targets.length !== 1) throw new Error("请选择一门理论课");
      const course = await service.findTarget(targets[0]);
      if (!course) throw new Error("未找到指定理论教学班");
      const labs = course.hasTest ? await service.labs(targets[0]) : [];
      const enrolled = await service.selected();
      json(res, 200, { course: publicCourse(course), batch,
        labs: labs.map(item => ({ ...publicCourse(item),
          enrolled: enrolled.has(item.clazzId),
          availability: courseAvailability(item, { lab: true }) })) });
      return;
    }
    const enrolled = await service.selected();
    const result = [];
    for (const target of targets) {
      const course = await service.findTarget(target);
      result.push({ target, course: publicCourse(course), selected: enrolled.has(target.clazzId),
        availability: courseAvailability(course) });
    }
    json(res, 200, { result, batch });
  } catch (error) {
    json(res, 400, { error: error.message || "查询失败" });
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log("课程查询工作台 (" + (school ? "学校查询" : "模拟数据") + ") http://127.0.0.1:" + port);
});
function shutdown() { stopMonitor(); clearMonitorTimer(); server.close(); }
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
