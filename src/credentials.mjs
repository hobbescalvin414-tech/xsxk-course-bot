function validateCredentials(value) {
  if (!value || typeof value !== "object") {
    throw new TypeError("Credential source returned an invalid value");
  }

  const token = typeof value.token === "string" ? value.token.trim() : "";
  if (!token) throw new Error("Credential source did not provide a token");

  const batchId =
    typeof value.batchId === "string" && value.batchId.trim()
      ? value.batchId.trim()
      : null;

  return Object.freeze({ token, batchId });
}

export class StaticCredentialSource {
  #value;

  constructor(value) {
    this.#value = validateCredentials(value);
  }

  async getCredentials() {
    return this.#value;
  }
}

export class EnvironmentCredentialSource {
  #env;
  #tokenName;
  #batchName;

  constructor({
    env = process.env,
    tokenName = "XSXK_TOKEN",
    batchName = "XSXK_BOOTSTRAP_BATCH_ID",
  } = {}) {
    this.#env = env;
    this.#tokenName = tokenName;
    this.#batchName = batchName;
  }

  async getCredentials() {
    return validateCredentials({
      token: this.#env[this.#tokenName],
      batchId: this.#env[this.#batchName],
    });
  }
}

export class FileCredentialSource {
  #path;
  #readFile;

  constructor(path, { readFile } = {}) {
    if (!path) throw new TypeError("Credential file path is required");
    this.#path = path;
    this.#readFile = readFile;
  }

  async getCredentials() {
    const readFile =
      this.#readFile ?? (await import("node:fs/promises")).readFile;
    const parsed = JSON.parse(await readFile(this.#path, "utf8"));
    return validateCredentials(parsed);
  }
}

export class CredentialManager {
  #sources;
  #cached = null;
  #lastRefreshAt = 0;
  #now;
  #minimumRefreshGapMs;

  constructor(sources, { now = Date.now, minimumRefreshGapMs = 0 } = {}) {
    this.#sources = Array.isArray(sources) ? sources : [sources];
    if (this.#sources.length === 0) {
      throw new TypeError("At least one credential source is required");
    }
    this.#now = now;
    this.#minimumRefreshGapMs = minimumRefreshGapMs;
  }

  async get({ forceRefresh = false } = {}) {
    if (!forceRefresh && this.#cached) return this.#cached;

    const currentTime = this.#now();
    if (
      forceRefresh &&
      this.#cached &&
      currentTime - this.#lastRefreshAt < this.#minimumRefreshGapMs
    ) {
      return this.#cached;
    }

    const failures = [];
    for (const source of this.#sources) {
      try {
        const credentials = await source.getCredentials();
        this.#cached = validateCredentials(credentials);
        this.#lastRefreshAt = currentTime;
        return this.#cached;
      } catch (error) {
        failures.push(error);
      }
    }

    const error = new Error("No credential source returned a usable credential");
    error.causes = failures;
    throw error;
  }
}
