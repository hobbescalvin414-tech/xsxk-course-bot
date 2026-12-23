import { classifyGatewayFrame } from "./classifier.mjs";

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new DOMException("Operation aborted", "AbortError");
}

export class ResultInbox {
  #now;
  #recent = new Map();
  #waiters = new Map();
  #queueListeners = new Set();

  constructor({ now = Date.now } = {}) {
    this.#now = now;
  }

  onQueued(listener) {
    this.#queueListeners.add(listener);
    return () => this.#queueListeners.delete(listener);
  }

  publish(rawFrame) {
    const frame = typeof rawFrame === "string" ? JSON.parse(rawFrame) : rawFrame;
    const result = classifyGatewayFrame(frame);
    if (!result || result.kind === "unrelated") return null;

    const stamped = { ...result, receivedAt: this.#now() };
    // Queue progress is not a final reply and must not hide one in the cache.
    if (stamped.kind === "queued") {
      for (const listener of this.#queueListeners) listener(stamped);
      return stamped;
    }
    const history = this.#recent.get(stamped.clazzId) ?? [];
    history.push(stamped);
    if (history.length > 20) history.splice(0, history.length - 20);
    this.#recent.set(stamped.clazzId, history);

    for (const [key, waiter] of [...this.#waiters.entries()]) {
      if (
        waiter.clazzId === stamped.clazzId &&
        stamped.receivedAt >= waiter.after
      ) {
        this.#waiters.delete(key);
        clearTimeout(waiter.timer);
        waiter.signal?.removeEventListener("abort", waiter.onAbort);
        waiter.resolve(stamped);
      }
    }
    return stamped;
  }

  peek(clazzId, after = 0) {
    return this.#recent.get(String(clazzId))?.findLast((item) => item.receivedAt >= after);
  }

  waitFor(clazzId, { after = 0, timeoutMs = Infinity, signal } = {}) {
    clazzId = String(clazzId);
    if (signal?.aborted) return Promise.reject(abortError(signal));

    const existing = this.peek(clazzId, after);
    if (existing) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const key = Symbol(clazzId);
      const waiter = {
        clazzId,
        after,
        signal,
        resolve,
        timer: null,
        onAbort: null,
      };
      if (Number.isFinite(timeoutMs)) {
        waiter.timer = setTimeout(() => {
          this.#waiters.delete(key);
          signal?.removeEventListener("abort", waiter.onAbort);
          resolve(null);
        }, Math.max(0, timeoutMs));
      }
      waiter.onAbort = () => {
        this.#waiters.delete(key);
        clearTimeout(waiter.timer);
        reject(abortError(signal));
      };
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      this.#waiters.set(key, waiter);
    });
  }
}

function messageText(value) {
  if (typeof value === "string") return value;
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString("utf8");
  return String(value ?? "");
}

export class WebSocketGateway {
  #url;
  #WebSocketImpl;
  #now;
  #heartbeatMs;
  #deadAfterMs;
  #reconnectMinMs;
  #reconnectMaxMs;
  #onState;
  #socket = null;
  #running = false;
  #connected = false;
  #lastMessageAt = 0;
  #heartbeat = null;
  #watchdog = null;
  #firstOpen = null;
  #resolveFirstOpen = null;
  #rejectFirstOpen = null;

  constructor({
    url,
    WebSocketImpl = globalThis.WebSocket,
    now = Date.now,
    heartbeatMs = 5000,
    deadAfterMs = 11000,
    reconnectMinMs = 250,
    reconnectMaxMs = 3000,
    onState = () => {},
  }) {
    if (typeof WebSocketImpl !== "function") {
      throw new TypeError("A WebSocket implementation is required");
    }
    this.#url = url;
    this.#WebSocketImpl = WebSocketImpl;
    this.#now = now;
    this.#heartbeatMs = heartbeatMs;
    this.#deadAfterMs = deadAfterMs;
    this.#reconnectMinMs = reconnectMinMs;
    this.#reconnectMaxMs = reconnectMaxMs;
    this.#onState = onState;
    this.inbox = new ResultInbox({ now });
  }

  get connected() {
    return this.#connected;
  }

  start() {
    if (this.#firstOpen) return this.#firstOpen;
    this.#running = true;
    this.#firstOpen = new Promise((resolve, reject) => {
      this.#resolveFirstOpen = resolve;
      this.#rejectFirstOpen = reject;
    });
    void this.#run();
    return this.#firstOpen;
  }

  stop() {
    this.#running = false;
    this.#cleanupSocket();
    this.#emit("stopped");
    this.#rejectFirstOpen?.(new Error("WebSocket gateway stopped before opening"));
  }

  async #run() {
    let reconnectDelay = this.#reconnectMinMs;
    while (this.#running) {
      const openedAt = await this.#connectOnce();
      if (!this.#running) break;
      if (openedAt !== null) reconnectDelay = this.#reconnectMinMs;
      this.#emit("reconnecting");
      await new Promise((resolve) => setTimeout(resolve, reconnectDelay));
      reconnectDelay = Math.min(this.#reconnectMaxMs, reconnectDelay * 2);
    }
  }

  #connectOnce() {
    return new Promise((resolve) => {
      let openedAt = null;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearInterval(this.#heartbeat);
        clearInterval(this.#watchdog);
        this.#heartbeat = null;
        this.#watchdog = null;
        this.#connected = false;
        this.#socket = null;
        resolve(openedAt);
      };

      try {
        const socket = new this.#WebSocketImpl(this.#url);
        this.#socket = socket;
        socket.addEventListener("open", () => {
          if (!this.#running) return socket.close();
          openedAt = this.#now();
          this.#connected = true;
          this.#lastMessageAt = openedAt;
          this.#emit("open");
          this.#resolveFirstOpen?.();
          socket.send("hi");
          this.#heartbeat = setInterval(() => {
            if (socket.readyState === 1) socket.send("hi");
          }, this.#heartbeatMs);
          this.#watchdog = setInterval(() => {
            if (
              this.#now() - this.#lastMessageAt > this.#deadAfterMs &&
              socket.readyState === 1
            ) {
              socket.close();
            }
          }, Math.min(2000, this.#deadAfterMs));
          this.#heartbeat.unref?.();
          this.#watchdog.unref?.();
        });
        socket.addEventListener("message", (event) => {
          this.#lastMessageAt = this.#now();
          try {
            this.inbox.publish(messageText(event.data));
          } catch {
            this.#emit("invalid_frame");
          }
        });
        socket.addEventListener("error", () => this.#emit("error"));
        socket.addEventListener("close", () => {
          this.#emit("close");
          finish();
        });
      } catch {
        this.#emit("error");
        finish();
      }
    });
  }

  #cleanupSocket() {
    clearInterval(this.#heartbeat);
    clearInterval(this.#watchdog);
    this.#heartbeat = null;
    this.#watchdog = null;
    if (this.#socket) {
      try {
        this.#socket.close();
      } catch {
        // The socket may already be closed.
      }
    }
    this.#socket = null;
    this.#connected = false;
  }

  #emit(state) {
    try {
      this.#onState(state);
    } catch {
      // Telemetry must not stop the reconnection loop.
    }
  }
}
