#!/usr/bin/env node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { CredentialManager, FileCredentialSource, StaticCredentialSource } from "../src/credentials.mjs";
import { SchoolCourseLookup } from "../src/course-operations.mjs";
import { XsxkHttpClient } from "../src/http-client.mjs";
import { DEFAULT_CREDENTIAL_PATH } from "../src/session.mjs";
import { RestrictedCourseFlowCheck, TEST_COURSE, SIGNAL_TEST_COURSE } from "../src/course-flow-check.mjs";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));

function usage() {
  console.log("用法：node bin/verify-course-flows.mjs --confirm-test --course information|signal --mode handoff|watch|hybrid");
  console.log("仅验证两门预先约定的原教学班。每次测试只执行一次低频退选和恢复。");
}

let options;
try {
  const { values } = parseArgs({ options: {
    "confirm-test": { type: "boolean" }, course: { type: "string" }, mode: { type: "string" }, help: { type: "boolean" },
  }, strict: true });
  if (values.help || process.argv.length === 2) { usage(); process.exit(0); }
  if (!values["confirm-test"] || !["information", "signal"].includes(values.course) ||
      !["handoff", "watch", "hybrid"].includes(values.mode)) throw new Error("请明确指定课程、验证模式与操作确认");
  options = values;
} catch (error) {
  usage();
  console.error(error.message);
  process.exit(2);
}

const lockPath = join(dirname(DEFAULT_CREDENTIAL_PATH), "xsxk-restricted-flow.lock");
let lock;
try {
  await mkdir(dirname(lockPath), { recursive: true });
  try {
    lock = await open(lockPath, "wx");
  } catch (error) {
    if (error.code === "EEXIST") throw new Error("已有受控测试锁，请核对另一任务及实际已选状态");
    throw error;
  }
  await lock.writeFile(String(process.pid));
  const { stdout } = await execute(process.execPath,
    ["bin/xsxk.mjs", "status", "--offline", "--json"], { cwd: root, timeout: 5000 });
  const state = JSON.parse(stdout);
  if (state.running || state.keepalive.active) throw new Error("已有选课或保活任务，停止真实测试");
  const snapshot = await new FileCredentialSource(DEFAULT_CREDENTIAL_PATH).getCredentials();
  const credentials = new CredentialManager(new StaticCredentialSource(snapshot));
  const client = new XsxkHttpClient({ credentials });
  const lookup = new SchoolCourseLookup({ client, credentials, campus: "2" });
  const test = new RestrictedCourseFlowCheck({
    lookup, client, target: options.course === "signal" ? SIGNAL_TEST_COURSE : TEST_COURSE,
    emit: event => console.log(JSON.stringify(event)),
  });
  const result = await test.run([options.mode]);
  console.log(JSON.stringify({ ok: true, result }));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message }));
  process.exitCode = 1;
} finally {
  if (lock) {
    await lock.close();
    await rm(lockPath, { force: true });
  }
}
