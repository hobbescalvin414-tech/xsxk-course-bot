const TRANSIENT_PATTERNS =
  /暂未开始|尚未开始|未到.*时间|稍后|稍候|拥挤|繁忙|频繁|超时|网络|请重试|重试|排队中|处理中|系统异常|服务异常/i;
const TERMINAL_PATTERNS = /本轮次.*已结束|选课.*已结束|不在.*选课时间|已过.*截止/i;
const CANDIDATE_FAILED_PATTERNS =
  /已满|选满|满员|余量不足|容量不足|人数.*上限|时间冲突|课程冲突|不能选|不可选|不允许|无权限|不符合|不属于|重复选课|不可重复|已退课|已结束该教学班/i;
const ALREADY_SELECTED_PATTERNS = /课程已选|已经选中|已选中该|已选过|不能重复选|重复选课/i;

function normalizedResponse(response) {
  return {
    httpStatus: Number(response?.httpStatus ?? 200),
    code: response?.code ?? null,
    msg: typeof response?.msg === "string" ? response.msg : "",
  };
}

export function classifyAddResponse(response) {
  const { httpStatus, code, msg } = normalizedResponse(response);
  const numericCode = Number(code);

  if (
    [401, 402, 403].includes(httpStatus) ||
    [401, 402, 403].includes(numericCode)
  ) {
    return { kind: "auth_failed" };
  }
  if (numericCode === 429 || httpStatus === 429) {
    return { kind: "retry", reason: "rate_limited" };
  }
  if (numericCode === 200) {
    return { kind: "queued" };
  }
  if (numericCode === 301) {
    return { kind: "confirm" };
  }
  if (TERMINAL_PATTERNS.test(msg)) {
    return { kind: "session_ended", message: msg };
  }
  if (TRANSIENT_PATTERNS.test(msg)) {
    return {
      kind: "retry",
      reason: /暂未开始|尚未开始|未到.*时间/.test(msg) ? "not_open" : "transient",
      message: msg,
    };
  }
  if (ALREADY_SELECTED_PATTERNS.test(msg)) {
    return { kind: "verify_selection", reason: "already_selected", message: msg };
  }
  if (CANDIDATE_FAILED_PATTERNS.test(msg)) {
    return { kind: "candidate_failed", message: msg };
  }
  if (!response?.jsonParsed || httpStatus >= 500 || numericCode === 0) {
    return { kind: "retry", reason: "transport_response", message: msg };
  }
  if (msg) {
    return { kind: "unknown_business", message: msg };
  }
  return { kind: "retry", reason: "empty_business_response" };
}

function parseMaybeJson(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

export function classifyGatewayFrame(frame) {
  if (!frame || typeof frame !== "object") return null;

  const rawData = parseMaybeJson(frame.data);
  if (rawData === "heart") return null;
  const data =
    rawData && typeof rawData === "object" && !Array.isArray(rawData)
      ? rawData
      : null;
  if (!data) return null;

  const clazzId = data.clazzId ?? data.JXBID ?? data.jxbId ?? frame.clazzId;
  if (!clazzId) return null;

  const operationType =
    data.operationType == null ? null : Number(data.operationType);
  const code = frame.code == null ? null : Number(frame.code);
  const message = typeof frame.msg === "string" ? frame.msg : "";
  const base = {
    clazzId: String(clazzId),
    operationType,
    code,
    message,
    data,
  };

  if (operationType !== null && operationType !== 1) {
    return { ...base, kind: "unrelated" };
  }
  if (code === 200 && operationType === 1) {
    return { ...base, kind: "success" };
  }
  if (code !== 200 && (operationType === 1 || operationType === null)) {
    if (TERMINAL_PATTERNS.test(message)) {
      return { ...base, kind: "session_ended" };
    }
    if (TRANSIENT_PATTERNS.test(message)) {
      return { ...base, kind: "retry_failure" };
    }
    return { ...base, kind: "failure" };
  }
  if (code === 200 && operationType === null) {
    return { ...base, kind: "ambiguous" };
  }
  return { ...base, kind: "ambiguous" };
}

export function isPermanentFailure(action) {
  return action?.kind === "candidate_failed";
}
