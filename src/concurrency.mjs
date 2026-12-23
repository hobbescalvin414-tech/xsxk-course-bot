function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error("Request wait aborted");
  error.name = "AbortError";
  return error;
}

export class PriorityRequestGate {
  #maxInFlight;
  #active = 0;
  #sequence = 0;
  #queue = [];

  constructor({ maxInFlight = 10 } = {}) {
    if (!Number.isInteger(maxInFlight) || maxInFlight < 1) {
      throw new TypeError("maxInFlight must be a positive integer");
    }
    this.#maxInFlight = maxInFlight;
  }

  get active() {
    return this.#active;
  }

  get queued() {
    return this.#queue.length;
  }

  acquire(priority, signal) {
    const numericPriority = Number(priority);
    if (!Number.isFinite(numericPriority)) {
      return Promise.reject(new TypeError("Request priority must be a number"));
    }
    if (signal?.aborted) return Promise.reject(abortError(signal));

    if (this.#active < this.#maxInFlight && this.#queue.length === 0) {
      this.#active += 1;
      return Promise.resolve(this.#createRelease());
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        priority: numericPriority,
        sequence: this.#sequence,
        signal,
        resolve,
        reject,
        onAbort: null,
      };
      this.#sequence += 1;
      waiter.onAbort = () => {
        const index = this.#queue.indexOf(waiter);
        if (index >= 0) this.#queue.splice(index, 1);
        reject(abortError(signal));
      };
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      this.#queue.push(waiter);
    });
  }

  #createRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active -= 1;
      this.#drain();
    };
  }

  #drain() {
    while (this.#active < this.#maxInFlight && this.#queue.length > 0) {
      this.#queue.sort(
        (left, right) =>
          left.priority - right.priority || left.sequence - right.sequence,
      );
      const waiter = this.#queue.shift();
      waiter.signal?.removeEventListener("abort", waiter.onAbort);
      if (waiter.signal?.aborted) {
        waiter.reject(abortError(waiter.signal));
        continue;
      }
      this.#active += 1;
      waiter.resolve(this.#createRelease());
    }
  }
}
