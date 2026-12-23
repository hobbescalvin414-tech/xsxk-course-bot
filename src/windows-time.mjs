import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Elevate only the fixed Windows time-service commands, never the course runner.
export async function syncWindowsTime(signal) {
  if (process.platform !== "win32") return "unsupported";
  const system = join(process.env.SystemRoot, "System32");
  const shell = join(system, "WindowsPowerShell", "v1.0", "powershell.exe");
  // An unanswered UAC dialog must not start a late resync after the caller timed out.
  const expires = Date.now() + 10000;
  const command = [
    `if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -gt ${expires}) { exit 2 }`,
    "Start-Service -Name W32Time -ErrorAction Stop",
    "& $env:SystemRoot\\System32\\w32tm.exe /resync /rediscover",
    "exit $LASTEXITCODE",
  ].join("; ");
  const elevate = [
    "$ErrorActionPreference = 'Stop'",
    `$p = Start-Process -FilePath (Join-Path $PSHOME powershell.exe) -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile -NonInteractive -Command "${command}"' -PassThru -Wait`,
    "exit $p.ExitCode",
  ].join("; ");
  await run(shell, ["-NoProfile", "-NonInteractive", "-Command", elevate], {
    cwd: system, windowsHide: true, timeout: 12000, signal,
  });
  return "ok";
}
