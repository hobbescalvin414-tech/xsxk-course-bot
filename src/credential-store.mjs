import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export class FileCredentialVault {
  #filePath;
  #fs;

  constructor(filePath, { fs = null } = {}) {
    if (!filePath) throw new TypeError("Credential vault path is required");
    this.#filePath = filePath;
    this.#fs = fs;
  }

  get filePath() {
    return this.#filePath;
  }

  async save({ token, batchId }) {
    token = typeof token === "string" ? token.trim() : "";
    batchId = typeof batchId === "string" ? batchId.trim() : "";
    if (!token) throw new TypeError("Cannot save an empty token");
    if (!batchId) throw new TypeError("Cannot save credentials without a bootstrap batchId");

    const fs = this.#fs ?? {
      chmod,
      mkdir,
      rename,
      rm,
      writeFile,
    };
    const directory = path.dirname(this.#filePath);
    await fs.mkdir(directory, { recursive: true });
    const temporaryPath = `${this.#filePath}.${process.pid}.${Date.now()}.tmp`;
    const serialized = `${JSON.stringify({ token, batchId }, null, 2)}\n`;
    try {
      await fs.writeFile(temporaryPath, serialized, { encoding: "utf8", mode: 0o600 });
      try {
        await fs.rename(temporaryPath, this.#filePath);
      } catch {
        await fs.rm(this.#filePath, { force: true });
        await fs.rename(temporaryPath, this.#filePath);
      }
      await fs.chmod(this.#filePath, 0o600).catch(() => {});
    } finally {
      await fs.rm(temporaryPath, { force: true }).catch(() => {});
    }
  }

  async read() {
    return JSON.parse(await readFile(this.#filePath, "utf8"));
  }
}
