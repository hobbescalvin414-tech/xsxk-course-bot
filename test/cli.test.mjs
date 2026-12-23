import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = path.join(projectRoot, "bin", "xsxk.mjs");

async function runCli(args, stateDirectory) {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [cliPath, ...args],
      {
        cwd: projectRoot,
        env: { ...process.env, XSXK_STATE_DIR: stateDirectory },
        timeout: 10000,
        windowsHide: true,
      },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    return {
      exitCode: typeof error.code === "number" ? error.code : 1,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
    };
  }
}

async function withStateDirectory(callback) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "xsxk-cli-test-"));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("CLI imports a validated plan and exposes it to status", async () => {
  await withStateDirectory(async (stateDirectory) => {
    const imported = await runCli(
      ["import", "config/recommended.json", "--json"],
      stateDirectory,
    );
    assert.equal(imported.exitCode, 0);
    const importResult = JSON.parse(imported.stdout);
    assert.equal(importResult.targetCount, 2);
    assert.equal(importResult.candidateCount, 3);
    assert.equal(importResult.plan.concurrency.maxInFlight, 10);
    assert.equal(importResult.plan.concurrency.initialBurstSize, 1);
    assert.equal(importResult.plan.concurrency.launchIntervalMs, 50);
    assert.equal(importResult.plan.concurrency.firstCourseLeadMs, 100);
    assert.equal(importResult.plan.syncWindowsTime, false);

    const status = await runCli(
      ["status", "--offline", "--json"],
      stateDirectory,
    );
    assert.equal(status.exitCode, 0);
    const statusResult = JSON.parse(status.stdout);
    assert.equal(statusResult.plan.imported, true);
    assert.equal(statusResult.plan.targetCount, 2);
    assert.equal(statusResult.plan.targets[0].name, "示例课程一");
    assert.equal(statusResult.running, false);
    assert.equal(statusResult.keepalive.active, false);
    assert.equal(status.stdout.includes('"token"'), false);

    const activePlan = JSON.parse(
      await readFile(path.join(stateDirectory, "active-plan.json"), "utf8"),
    );
    assert.equal(activePlan.targets.length, 2);
  });
});

test("CLI reports invalid plans as structured JSON errors", async () => {
  await withStateDirectory(async (stateDirectory) => {
    const invalidPath = path.join(stateDirectory, "bad-plan.json");
    await writeFile(invalidPath, '{"targets":[],"options":{}}', "utf8");
    const result = await runCli(
      ["import", invalidPath, "--json"],
      stateDirectory,
    );
    assert.equal(result.exitCode, 1);
    const error = JSON.parse(result.stderr);
    assert.equal(error.ok, false);
    assert.equal(error.code, "INVALID_PLAN");
    assert.match(error.message, /target course/i);
  });
});

test("status detects a live managed process and stop terminates it", async () => {
  await withStateDirectory(async (stateDirectory) => {
    const child = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { stdio: "ignore", windowsHide: true },
    );
    try {
      await writeFile(
        path.join(stateDirectory, "runtime.json"),
        JSON.stringify({
          command: "run",
          pid: child.pid,
          startedAt: new Date().toISOString(),
          status: "waiting",
        }),
        "utf8",
      );

      const before = JSON.parse(
        (await runCli(["status", "--offline", "--json"], stateDirectory)).stdout,
      );
      assert.equal(before.running, true);
      assert.equal(before.process.pid, child.pid);

      const stopped = await runCli(
        ["stop", "run", "--json"],
        stateDirectory,
      );
      assert.equal(stopped.exitCode, 0);
      const stopResult = JSON.parse(stopped.stdout);
      assert.equal(stopResult.stopped, true);
      assert.equal(stopResult.stoppedCount, 1);
      assert.equal(stopResult.processes[0].pid, child.pid);

      const after = JSON.parse(
        (await runCli(["status", "--offline", "--json"], stateDirectory)).stdout,
      );
      assert.equal(after.running, false);
      assert.equal(after.staleRuntimeFile, false);
    } finally {
      if (child.exitCode == null) child.kill("SIGKILL");
    }
  });
});

test("CLI exposes keepalive and heartbeat as the same command", async () => {
  await withStateDirectory(async (stateDirectory) => {
    const help = await runCli(["help"], stateDirectory);
    assert.equal(help.exitCode, 0);
    assert.match(help.stdout, /xsxk import FILE/);
    assert.match(help.stdout, /xsxk keepalive/);
    assert.match(help.stdout, /xsxk status/);
    assert.match(help.stdout, /xsxk run/);

    const stopped = await runCli(
      ["stop", "heartbeat", "--json"],
      stateDirectory,
    );
    assert.equal(stopped.exitCode, 0);
    const stop = JSON.parse(stopped.stdout);
    assert.equal(stop.target, "keepalive");
    assert.equal(stop.stopped, false);
  });
});
