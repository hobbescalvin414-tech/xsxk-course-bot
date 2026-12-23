import os from "node:os";
import path from "node:path";

import {
  ensureCaptureBrowser,
  readBrowserCredentials,
  verifyBrowserCredentials,
} from "./browser-capture.mjs";
import { FileCredentialVault } from "./credential-store.mjs";
import { delay } from "./time.mjs";

export const DEFAULT_CREDENTIAL_PATH = path.join(
  os.tmpdir(),
  "xsxk-credentials.json",
);

function fingerprintOf(credentials) {
  return `${credentials.token}:${credentials.batchId}`;
}

export async function acquireCredentials({
  port = 9222,
  vaultPath = DEFAULT_CREDENTIAL_PATH,
  launch = true,
  forceBrowser = false,
  pollIntervalMs = 500,
  signal,
  onStatus = () => {},
} = {}) {
  const vault = new FileCredentialVault(vaultPath);

  if (!forceBrowser) {
    try {
      const stored = await vault.read();
      const verification = await verifyBrowserCredentials(stored);
      if (verification.valid) {
        onStatus({ type: "credential_reused", path: vault.filePath });
        return {
          credentials: stored,
          fingerprint: fingerprintOf(stored),
          vault,
          source: "file",
        };
      }
    } catch {
      // A missing or expired file credential falls through to browser capture.
    }
  }

  if (launch) {
    const browser = await ensureCaptureBrowser({ port });
    onStatus({
      type: browser.launched ? "browser_launched" : "browser_connected",
    });
  }

  let announcedPending = false;
  while (!signal?.aborted) {
    try {
      const credentials = await readBrowserCredentials({ port });
      const verification = await verifyBrowserCredentials(credentials);
      if (verification.valid) {
        await vault.save(credentials);
        onStatus({
          type: "credential_captured",
          path: vault.filePath,
          tokenLength: credentials.token.length,
        });
        return {
          credentials,
          fingerprint: fingerprintOf(credentials),
          vault,
          source: "browser",
        };
      }
      if (!announcedPending) {
        onStatus({ type: "credential_pending" });
        announcedPending = true;
      }
    } catch {
      // The login page may not have produced sessionStorage values yet.
    }
    await delay(pollIntervalMs, signal);
  }

  const error = new Error("Credential acquisition aborted");
  error.name = "AbortError";
  throw error;
}

export async function watchBrowserCredentials({
  port = 9222,
  vault,
  initialFingerprint = "",
  pollIntervalMs = 1000,
  pauseVerification = () => false,
  signal,
  onStatus = () => {},
} = {}) {
  if (!vault) throw new TypeError("A credential vault is required");
  let fingerprint = initialFingerprint;

  while (!signal?.aborted) {
    try {
      const credentials = await readBrowserCredentials({ port });
      const candidateFingerprint = fingerprintOf(credentials);
      if (candidateFingerprint !== fingerprint && !pauseVerification()) {
        const verification = await verifyBrowserCredentials(credentials);
        if (verification.valid) {
          await vault.save(credentials);
          fingerprint = candidateFingerprint;
          onStatus({
            type: "credential_updated",
            tokenLength: credentials.token.length,
          });
        }
      }
    } catch {
      // Keep trying while the engine owns the session lifetime.
    }
    try {
      await delay(pollIntervalMs, signal);
    } catch {
      break;
    }
  }
}
