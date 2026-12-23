import { responseRequiresLogin, responseSucceeded } from "./http-client.mjs";

export const GROUPED_CLASS_TYPES = new Set(["TJKC", "FANKC", "FAWKC", "TYKC"]);
export const SUPPORTED_CLASS_TYPES = new Set([
  "TJKC",
  "FANKC",
  "FAWKC",
  "TYKC",
  "XGKC",
  "ALLKC",
]);

function flag(value) {
  return value === true || value === 1 || value === "1";
}

function numeric(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function text(value) {
  return value === null || value === undefined ? "" : String(value);
}

export function normalizeClass(rawClass, parentRow, clazzType) {
  const clazzId = text(rawClass.JXBID ?? rawClass.clazzId).trim();
  if (!clazzId) return null;

  const secretVal = rawClass.secretVal ?? parentRow?.secretVal;
  return {
    clazzId,
    clazzType,
    courseCode: text(rawClass.KCH ?? parentRow?.KCH),
    courseName: text(rawClass.KCM ?? parentRow?.KCM),
    courseSequence: text(rawClass.KXH),
    teacher: text(rawClass.SKJS),
    teacherTitle: text(rawClass.SKJSZC),
    secretVal: secretVal == null ? "" : String(secretVal),
    credits: numeric(rawClass.XF ?? parentRow?.XF),
    capacity: numeric(rawClass.KRL ?? rawClass.classCapacity),
    selectedCount: numeric(rawClass.YXRS ?? rawClass.numberOfSelected),
    alreadySelected: flag(rawClass.SFYX ?? parentRow?.SFYX),
    full: flag(rawClass.SFYM),
    conflict: flag(rawClass.SFCT),
    restricted: flag(rawClass.SFXZXK),
    hasTest: flag(rawClass.hasTest),
    testTeachingClassId: text(rawClass.testTeachingClassID),
    hasBook: flag(rawClass.hasBook),
    scheduleText: text(rawClass.YPSJDD ?? rawClass.SKSJ),
    campus: text(rawClass.campus ?? rawClass.teachCampus),
  };
}

export function normalizeCatalogRows(rows, clazzType) {
  const result = [];
  for (const row of rows ?? []) {
    if (Array.isArray(row?.tcList)) {
      for (const item of row.tcList) {
        const normalized = normalizeClass(item, row, clazzType);
        if (normalized) result.push(normalized);
      }
    } else {
      const normalized = normalizeClass(row, null, clazzType);
      if (normalized) result.push(normalized);
    }
  }
  return result;
}

export class Catalog {
  #byId = new Map();
  #byTypeAndId = new Map();

  constructor(entries = []) {
    for (const entry of entries) {
      this.#byId.set(entry.clazzId, entry);
      this.#byTypeAndId.set(`${entry.clazzType}:${entry.clazzId}`, entry);
    }
  }

  get(clazzId, clazzType = null) {
    if (clazzType) {
      const typed = this.#byTypeAndId.get(`${clazzType}:${String(clazzId)}`);
      if (typed) return typed;
    }
    return this.#byId.get(String(clazzId)) ?? null;
  }

  has(clazzId, clazzType = null) {
    if (clazzType && this.#byTypeAndId.has(`${clazzType}:${String(clazzId)}`)) {
      return true;
    }
    return this.#byId.has(String(clazzId));
  }

  get size() {
    return this.#byTypeAndId.size;
  }

  publicSnapshot() {
    return [...this.#byId.values()].map(({ secretVal, ...safe }) => safe);
  }
}

export async function fetchCatalog(
  client,
  {
    types,
    campus = "1",
    pageSize = 100,
    maxPages = 100,
    signal,
  },
) {
  const uniqueTypes = [...new Set(types)];
  const entries = [];

  for (const clazzType of uniqueTypes) {
    if (!SUPPORTED_CLASS_TYPES.has(clazzType)) {
      throw new TypeError(`Unsupported course-list type: ${clazzType}`);
    }

    let pageNumber = 1;
    let expectedTotal = null;
    while (pageNumber <= maxPages) {
      const payload = {
        teachingClassType: clazzType,
        pageNumber,
        pageSize,
        orderBy: "",
      };
      if (clazzType !== "ALLKC") payload.campus = campus;

      const response = await client.postJson("/elective/clazz/list", payload, {
        signal,
      });
      if (responseRequiresLogin(response)) {
        const error = new Error("Authentication required while reading courses");
        error.kind = "auth_failed";
        throw error;
      }
      if (!responseSucceeded(response)) {
        const error = new Error("Course-list request was rejected");
        error.kind = "catalog_failed";
        error.businessCode = response.code;
        throw error;
      }

      const rows = Array.isArray(response.data?.rows) ? response.data.rows : [];
      const total = numeric(response.data?.total);
      if (total !== null) expectedTotal = total;
      entries.push(...normalizeCatalogRows(rows, clazzType));

      if (rows.length === 0) break;
      if (expectedTotal !== null && pageNumber * pageSize >= expectedTotal) break;
      pageNumber += 1;
    }
  }

  return new Catalog(entries);
}

export function extractSelectedIds(payload) {
  const ids = new Set();

  function visit(value) {
    if (!value) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== "object") return;

    const directId = value.JXBID ?? value.clazzId ?? value.jxbId;
    if (directId) ids.add(String(directId));
    if (Array.isArray(value.tcList)) visit(value.tcList);
  }

  visit(payload);
  return ids;
}

export async function fetchSelectedIds(client, { signal } = {}) {
  const response = await client.postForm("/elective/select", {}, { signal });
  if (responseRequiresLogin(response)) {
    const error = new Error("Authentication required while reading selections");
    error.kind = "auth_failed";
    throw error;
  }
  if (!responseSucceeded(response)) {
    const error = new Error("Selected-course request was rejected");
    error.kind = "selection_failed";
    error.businessCode = response.code;
    throw error;
  }
  return extractSelectedIds(response.data);
}
