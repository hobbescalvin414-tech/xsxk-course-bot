const CAMPUS_UTC_OFFSET = "+08:00";

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new DOMException("Operation aborted", "AbortError");
}

export function parseServerTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value);
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{10,}$/.test(trimmed)) {
      return new Date(Number(trimmed));
    }
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
      return new Date(`${trimmed.replace(" ", "T")}${CAMPUS_UTC_OFFSET}`);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return new Date(parsed);
  }

  throw new TypeError("Unsupported server time value");
}

export function delay(milliseconds, signal) {
  const waitMs = Math.max(0, milliseconds);
  if (signal?.aborted) return Promise.reject(abortError(signal));

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, waitMs);

    function onAbort() {
      clearTimeout(timer);
      reject(abortError(signal));
    }

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class ServerClock {
  #localNow;
  #offsetMs;
  #anchor;

  constructor({ localNow = Date.now, offsetMs = 0 } = {}) {
    this.#localNow = localNow;
    this.#offsetMs = offsetMs;
  }

  get offsetMs() {
    if (this.#anchor) return this.now() - this.#localNow();
    return this.#offsetMs;
  }

  // A Windows time adjustment must not be added to the old server offset.
  // Measure elapsed time independently until the next server sample.
  holdServerTime() {
    this.#anchor = { server: this.now(), tick: performance.now() };
  }

  now() {
    if (this.#anchor) {
      return this.#anchor.server + Math.floor(performance.now() - this.#anchor.tick);
    }
    return this.#localNow() + this.#offsetMs;
  }

  sync(serverTime, requestStartedAt, requestFinishedAt = this.#localNow()) {
    const serverMilliseconds = parseServerTime(serverTime).getTime();
    const midpoint = (requestStartedAt + requestFinishedAt) / 2;
    this.#anchor = undefined;
    this.#offsetMs = Math.round(serverMilliseconds - midpoint);
    return {
      offsetMs: this.#offsetMs,
      roundTripMs: Math.max(0, requestFinishedAt - requestStartedAt),
    };
  }

  async waitUntil(targetTime, { signal, spinWindowMs = 20 } = {}) {
    const targetMs =
      targetTime instanceof Date ? targetTime.getTime() : Number(targetTime);
    if (!Number.isFinite(targetMs)) throw new TypeError("Invalid target time");

    while (true) {
      if (signal?.aborted) throw abortError(signal);
      const remaining = targetMs - this.now();
      if (remaining <= 0) return;

      if (remaining > spinWindowMs) {
        await delay(Math.min(1000, remaining - spinWindowMs), signal);
      } else {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }
}
