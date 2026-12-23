export class TransportError extends Error {
  constructor(code, message = "Course-selection API transport failed") {
    super(message);
    this.name = "TransportError";
    this.code = code;
  }
}

function isSuccessCode(code) {
  return Number(code) === 200;
}

export class XsxkHttpClient {
  #baseUrl;
  #origin;
  #referer;
  #credentials;
  #fetch;
  #timeoutMs;
  #localNow;
  #batchId = null;

  constructor({
    baseUrl = "https://newxk.urp.seu.edu.cn/xsxk",
    origin = "https://newxk.urp.seu.edu.cn",
    referer = `${origin}/xsxk/profile/index.html`,
    credentials,
    fetchImpl = globalThis.fetch,
    timeoutMs = 5000,
    localNow = Date.now,
  }) {
    if (!credentials?.get) {
      throw new TypeError("A credential manager is required");
    }
    if (typeof fetchImpl !== "function") {
      throw new TypeError("A fetch implementation is required");
    }

    this.#baseUrl = baseUrl.replace(/\/+$/, "");
    this.#origin = origin;
    this.#referer = referer;
    this.#credentials = credentials;
    this.#fetch = fetchImpl;
    this.#timeoutMs = timeoutMs;
    this.#localNow = localNow;
  }

  get batchId() {
    return this.#batchId;
  }

  setBatchId(batchId) {
    this.#batchId = batchId ? String(batchId) : null;
  }

  async postForm(endpoint, fields = {}, options = {}) {
    const body =
      fields instanceof URLSearchParams
        ? fields.toString()
        : new URLSearchParams(fields).toString();
    return this.#request(endpoint, {
      ...options,
      contentType: "application/x-www-form-urlencoded;charset=UTF-8",
      body,
    });
  }

  async postJson(endpoint, value = {}, options = {}) {
    return this.#request(endpoint, {
      ...options,
      contentType: "application/json;charset=UTF-8",
      body: JSON.stringify(value),
    });
  }

  async #request(
    endpoint,
    { contentType, body, signal, timeoutMs = this.#timeoutMs, forceRefresh = false },
  ) {
    const credential = await this.#credentials.get({ forceRefresh });
    const batchId = this.#batchId ?? credential.batchId;
    if (!batchId && endpoint !== "/web/now") {
      throw new Error("A bootstrap or active batchId is required for this endpoint");
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    const headers = {
      Accept: "application/json, text/plain, */*",
      Authorization: credential.token,
      Origin: this.#origin,
      Referer: this.#referer,
      "Content-Type": contentType,
    };
    if (batchId) headers.batchId = batchId;

    const startedAt = this.#localNow();
    try {
      const response = await this.#fetch(`${this.#baseUrl}${endpoint}`, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });
      const text = await response.text();
      const finishedAt = this.#localNow();

      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }

      return {
        httpStatus: response.status,
        ok: response.ok,
        code: parsed?.code ?? null,
        msg: typeof parsed?.msg === "string" ? parsed.msg : "",
        data: parsed?.data ?? null,
        jsonParsed: parsed !== null,
        timing: { startedAt, finishedAt },
      };
    } catch (error) {
      if (timedOut) throw new TransportError("ETIMEDOUT");
      if (signal?.aborted) {
        const aborted = new Error("Course-selection request aborted");
        aborted.name = "AbortError";
        throw aborted;
      }
      throw new TransportError(error?.code ?? "ENETWORK");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

export function responseSucceeded(response) {
  return isSuccessCode(response?.code);
}

export function responseRequiresLogin(response) {
  const code = Number(response?.code);
  return (
    [401, 402, 403].includes(Number(response?.httpStatus)) ||
    [401, 402, 403].includes(code)
  );
}
