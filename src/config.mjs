import { SUPPORTED_CLASS_TYPES } from "./catalog.mjs";

const RESERVED_CANDIDATE_FIELDS = new Set([
  "clazzType",
  "clazzId",
  "secretVal",
  "isConfirm",
]);

function requireNonEmptyString(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeExtraFields(value, label) {
  if (value == null) return Object.freeze({});
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label}.extraFields must be an object`);
  }

  const entries = Object.entries(value).filter(([key]) => {
    if (RESERVED_CANDIDATE_FIELDS.has(key)) {
      throw new TypeError(`${label}.extraFields cannot override ${key}`);
    }
    return true;
  });
  return Object.freeze(Object.fromEntries(entries.map(([key, item]) => [key, String(item)])));
}

export function normalizeTargets(rawTargets) {
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    throw new TypeError("At least one target course is required");
  }

  const targetIds = new Set();
  const candidateIds = new Set();
  const normalized = rawTargets.map((target, targetIndex) => {
    const id = requireNonEmptyString(target?.id, `targets[${targetIndex}].id`);
    if (targetIds.has(id)) throw new TypeError(`Duplicate target id: ${id}`);
    targetIds.add(id);

    const name = requireNonEmptyString(
      target?.name ?? id,
      `targets[${targetIndex}].name`,
    );
    const priority = Number(target?.priority);
    if (!Number.isFinite(priority)) {
      throw new TypeError(`targets[${targetIndex}].priority must be a number`);
    }
    if (!Array.isArray(target.candidates) || target.candidates.length === 0) {
      throw new TypeError(`Target ${id} must have at least one candidate`);
    }

    const candidates = target.candidates.map((candidate, candidateIndex) => {
      const label = `targets[${targetIndex}].candidates[${candidateIndex}]`;
      const clazzId = requireNonEmptyString(candidate?.clazzId, `${label}.clazzId`);
      if (candidateIds.has(clazzId)) {
        throw new TypeError(`Teaching class is configured more than once: ${clazzId}`);
      }
      candidateIds.add(clazzId);

      const clazzType = requireNonEmptyString(
        candidate?.clazzType,
        `${label}.clazzType`,
      ).toUpperCase();
      if (!SUPPORTED_CLASS_TYPES.has(clazzType)) {
        throw new TypeError(`${label}.clazzType is not supported`);
      }

      const candidateName =
        candidate?.name == null
          ? null
          : requireNonEmptyString(candidate.name, `${label}.name`);
      return Object.freeze({
        clazzId,
        clazzType,
        name: candidateName,
        extraFields: normalizeExtraFields(candidate?.extraFields, label),
      });
    });

    return Object.freeze({
      id,
      name,
      priority,
      originalIndex: targetIndex,
      candidates: Object.freeze(candidates),
    });
  });

  return Object.freeze(
    normalized
      .slice()
      .sort((left, right) => left.priority - right.priority || left.originalIndex - right.originalIndex)
      .map(({ originalIndex, ...target }) => Object.freeze(target)),
  );
}

export const DEFAULT_OPTIONS = Object.freeze({
  maxInFlight: 10,
  initialBurstSize: 10,
  launchIntervalMs: 50,
  submitTimeoutMs: 500,
  firstCourseIntervalMs: 0,
  firstCourseLeadMs: 100,
  syncWindowsTime: false,
  notOpenRetryMs: 400,
  retryIntervalMs: 150,
  retryMaxIntervalMs: 1000,
  unknownRetryLimit: 6,
  queueWaitMs: 500,
  statusPollMs: 400,
  selectionCacheMs: 150,
  finalKeepaliveBeforeOpenMs: 40000,
  gatewayOpenWaitMs: 2000,
  authRetryMs: 750,
  exhaustedCycleDelayMs: 1000,
  catalogRefreshMinMs: 1000,
  keepaliveIntervalMs: 60000,
  campus: "1",
  websocketBase: "wss://newxk.urp.seu.edu.cn/xsxk/websocket",
});

export function normalizeOptions(options = {}) {
  const merged = { ...DEFAULT_OPTIONS, ...options };
  if (typeof merged.syncWindowsTime !== "boolean") {
    throw new TypeError("syncWindowsTime must be a boolean");
  }
  for (const key of ["maxInFlight", "initialBurstSize", "submitTimeoutMs"]) {
    const value = Number(merged[key]);
    if (!Number.isInteger(value) || value < 1) {
      throw new TypeError(`${key} must be a positive integer`);
    }
    merged[key] = value;
  }
  if (options.initialBurstSize === undefined) {
    merged.initialBurstSize = Math.min(merged.initialBurstSize, merged.maxInFlight);
  }
  if (merged.initialBurstSize > merged.maxInFlight) {
    throw new TypeError("initialBurstSize cannot exceed maxInFlight");
  }
  for (const key of [
    "launchIntervalMs",
    "firstCourseIntervalMs",
    "firstCourseLeadMs",
    "notOpenRetryMs",
    "retryIntervalMs",
    "retryMaxIntervalMs",
    "queueWaitMs",
    "statusPollMs",
    "selectionCacheMs",
    "finalKeepaliveBeforeOpenMs",
    "gatewayOpenWaitMs",
    "authRetryMs",
    "exhaustedCycleDelayMs",
    "catalogRefreshMinMs",
    "keepaliveIntervalMs",
  ]) {
    const value = Number(merged[key]);
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError(`${key} must be a non-negative number`);
    }
    merged[key] = value;
  }
  merged.unknownRetryLimit = Math.max(1, Number(merged.unknownRetryLimit) || 1);
  return Object.freeze(merged);
}

export function requiredClassTypes(targets) {
  return [...new Set(targets.flatMap((target) => target.candidates.map((item) => item.clazzType)))];
}
