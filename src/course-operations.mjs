import { normalizeClass, SUPPORTED_CLASS_TYPES } from "./catalog.mjs";
import { responseRequiresLogin, responseSucceeded } from "./http-client.mjs";
import { delay, parseServerTime, ServerClock } from "./time.mjs";

function text(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(field + "不能为空");
  return value.trim();
}

function flag(value) {
  return value === true || value === 1 || value === "1";
}

export function normalizeCourseTarget(raw) {
  const clazzType = text(raw?.clazzType, "课程类别").toUpperCase();
  if (!SUPPORTED_CLASS_TYPES.has(clazzType) || clazzType === "ALLKC") {
    throw new TypeError("请选择可以选课的课程类别");
  }
  const courseCode = text(raw?.courseCode, "课程编号");
  const clazzId = text(raw?.clazzId, "教学班编号");
  const testClazzId = raw.testClazzId == null ? "" : String(raw.testClazzId).trim();
  return { clazzType, courseCode, clazzId, testClazzId };
}

function normalizedRow(row, parent, clazzType) {
  const normalized = normalizeClass(row, parent, clazzType);
  if (!normalized) return null;
  return { ...normalized, unavailable: flag(row.XKSM) };
}

function flattenRows(payload, clazzType, { strict = false } = {}) {
  if (strict && !Array.isArray(payload)) throw new Error("已选课程列表格式无效");
  const result = [];
  for (const row of Array.isArray(payload) ? payload : []) {
    const entries = Array.isArray(row?.tcList) ? row.tcList : [row];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") {
        if (strict) throw new Error("已选课程条目格式无效");
        continue;
      }
      const normalized = normalizedRow(entry, row, clazzType);
      if (normalized) result.push(normalized);
      else if (strict) throw new Error("已选课程缺少教学班编号");
    }
  }
  return result;
}

export function publicCourse(course) {
  if (!course) return null;
  const { secretVal, ...safe } = course;
  return { ...safe, secretAvailable: Boolean(secretVal) };
}

export function courseAvailability(course, { lab = false } = {}) {
  if (!course) return "missing";
  if (course.alreadySelected) return "selected";
  if (course.conflict) return "conflict";
  if (course.restricted) return "restricted";
  if (course.full || course.unavailable) return "full";
  if (!Number.isFinite(course.capacity) || !Number.isFinite(course.selectedCount) ||
      course.capacity < 0 || course.selectedCount < 0) return "unknown";
  if (course.selectedCount >= course.capacity) return "full";
  if (!lab && !course.secretVal) return "unavailable";
  return "available";
}

function checked(response, message) {
  if (responseRequiresLogin(response)) throw new Error("登录已失效，请重新登录");
  if (Number(response.httpStatus) === 429 || Number(response.code) === 429) {
    throw new Error("服务端限制请求频率，请稍后重试");
  }
  if (response.ok === false || !responseSucceeded(response)) {
    throw new Error(message + "（代码 " + String(response.code ?? response.httpStatus) + "）");
  }
  return response;
}

export class SchoolCourseLookup {
  #client;
  #credentials;
  #campus;
  #batch = null;

  constructor({ client, credentials, campus = "2", clock = new ServerClock() }) {
    this.#client = client;
    this.#credentials = credentials;
    this.#campus = String(campus);
    this.clock = clock;
  }

  get batch() { return this.#batch; }

  async #read(method, endpoint, body, signal) {
    let response = await this.#client[method](endpoint, body, { signal });
    if (responseRequiresLogin(response)) {
      response = await this.#client[method](endpoint, body, { signal, forceRefresh: true });
    }
    return checked(response, "查询失败");
  }

  async connect({ signal } = {}) {
    const credential = await this.#credentials.get({ forceRefresh: true });
    if (!credential.batchId) throw new Error("请先登录并进入选课轮次");
    this.#client.setBatchId(credential.batchId);
    const response = await this.#read("postForm", "/elective/seu/user",
      { batchId: credential.batchId }, signal);
    const batch = response.data?.student?.electiveBatchList?.find(
      item => String(item.code) === String(credential.batchId)
    );
    if (!batch) throw new Error("当前登录轮次不在可用轮次列表中");
    this.#batch = {
      code: batch.code,
      name: batch.name,
      typeCode: String(batch.typeCode),
      canSelect: batch.canSelect == null ? null : flag(batch.canSelect),
      opensAt: parseServerTime(batch.beginTime).getTime(),
      closesAt: parseServerTime(batch.endTime).getTime(),
    };
    if (!Number.isFinite(this.#batch.opensAt) || !Number.isFinite(this.#batch.closesAt)) {
      throw new Error("选课轮次时间无效");
    }
    return this.#batch;
  }

  async calibrate({ signal, samples = 3 } = {}) {
    if (!Number.isSafeInteger(samples) || samples < 1) throw new Error("校时采样次数无效");
    const readings = [];
    for (let index = 0; index < samples; index++) {
      if (index > 0) await delay(300, signal);
      try {
        const response = await this.#read("postForm", "/web/now", {}, signal);
        const serverTime = parseServerTime(response.data?.currentTime).getTime();
        const { startedAt, finishedAt } = response.timing ?? {};
        if (Number.isFinite(serverTime) && Number.isFinite(startedAt) &&
            Number.isFinite(finishedAt) && finishedAt >= startedAt) {
          readings.push({ serverTime, startedAt, finishedAt, rtt: finishedAt - startedAt });
        }
      } catch (error) {
        if (signal?.aborted || /登录已失效|限制请求频率/.test(error.message)) throw error;
      }
    }
    if (!readings.length) throw new Error("服务器时间校准失败");
    const best = readings.reduce((left, right) => right.rtt < left.rtt ? right : left);
    return { ...this.clock.sync(best.serverTime, best.startedAt, best.finishedAt),
      samples: readings.length, serverTime: this.clock.now() };
  }

  async findTarget(rawTarget, { signal } = {}) {
    const target = normalizeCourseTarget(rawTarget);
    const pageSize = 100;
    for (let pageNumber = 1; pageNumber <= 20; pageNumber++) {
      const response = await this.#read("postJson", "/elective/clazz/list", {
        teachingClassType: target.clazzType, pageNumber, pageSize, orderBy: "",
        campus: this.#campus, KEY: target.courseCode,
      }, signal);
      const rows = response.data?.rows ?? [];
      const match = flattenRows(rows, target.clazzType).find(
        row => row.clazzId === target.clazzId && row.courseCode === target.courseCode
      );
      if (match) return match;
      const rawTotal = response.data?.total;
      const total = rawTotal == null || rawTotal === "" ? null : Number(rawTotal);
      if (!rows.length || (Number.isFinite(total) ? pageNumber * pageSize >= total : rows.length < pageSize)) break;
    }
    return null;
  }

  async selected({ signal } = {}) {
    const response = await this.#read("postForm", "/elective/select", {}, signal);
    return new Map(flattenRows(response.data, null, { strict: true }).map(row => [row.clazzId, row]));
  }

  async labs(rawTarget, { signal } = {}) {
    const target = normalizeCourseTarget(rawTarget);
    const response = await this.#read("postForm", "/elective/clazz/test/list", {
      clazzType: target.clazzType, clazzId: target.clazzId,
    }, signal);
    return flattenRows(response.data, target.clazzType);
  }

}
