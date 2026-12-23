const TRANSIENT_PATTERNS =
  /稍后|稍候|拥挤|繁忙|频繁|超时|网络|重试|系统异常|服务异常|队列已满|入队失败/i;
const TERMINAL_PATTERNS = /(?:轮次|选课|抢课|批次).{0,12}已(?:经)?(?:结束|截止|关闭)|已过.*截止/i;
const NOT_OPEN_PATTERNS = /暂未开始|尚未开始|还未开始|未开放|未到.*时间|(?:不在|非|不是).*?(?:选课|抢课)(?:的)?(?:时间|时段)|(?:选课|抢课)时间未到/;
const QUEUED_PATTERNS = /(?:已|已经)(?:成功)?(?:进入|加入|在|提交至|提交到)(?:了)?(?:选课|抢课)?队列|(?:选课|抢课)队列中|正在排队|排队中|已入队|处理中/;
const FULL_PATTERNS = /已满|选满|满员|余量不足|容量不足|人数.*上限|名额已用完|无剩余名额/;
const CANDIDATE_FAILED_PATTERNS =
  /时间冲突|课程冲突|不能选|不可选|不允许|无权限|不符合|不属于|重复选课|不可重复|已退课|已结束该教学班/i;
const ALREADY_SELECTED_PATTERNS = /课程已选|已经选中|已选中该|已选过|不能重复选|重复选课/i;

// The add endpoint acknowledges acceptance. Only a matching result or the
// selected-course list can confirm enrollment.
function messageState(message) {
  const text = message.replace(/\s+/g, "");
  if (TERMINAL_PATTERNS.test(text)) return "ended";
  if (NOT_OPEN_PATTERNS.test(text)) return "not_open";
  if (/队列已满|入队失败|进入.*队列失败|未进入.*队列/.test(text)) return "transient";
  if (QUEUED_PATTERNS.test(text)) return "queued";
  if (ALREADY_SELECTED_PATTERNS.test(text)) return "verify";
  if (FULL_PATTERNS.test(text)) return "full";
  if (CANDIDATE_FAILED_PATTERNS.test(text)) return "rejected";
  if (TRANSIENT_PATTERNS.test(text)) return "transient";
  return null;
}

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
  if (numericCode === 301) return { kind: "confirm" };
  switch (messageState(msg)) {
    case "ended": return { kind: "session_ended", message: msg };
    case "not_open": return { kind: "retry", reason: "not_open", message: msg };
    case "queued": return { kind: "queued" };
    case "verify": return { kind: "verify_selection", reason: "already_selected", message: msg };
    case "full": return { kind: "candidate_failed", reason: "full", message: msg };
    case "rejected": return { kind: "candidate_failed", message: msg };
    case "transient": return { kind: "retry", reason: "transient", message: msg };
  }
  if (numericCode === 200) return { kind: "queued" };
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
  const message = typeof frame.msg === "string" ? frame.msg :
    typeof data.msg === "string" ? data.msg : "";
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
  switch (messageState(message)) {
    case "ended": return { ...base, kind: "session_ended" };
    case "not_open": return { ...base, kind: "retry_failure", reason: "not_open" };
    case "queued": return { ...base, kind: "queued" };
    case "verify": return { ...base, kind: "ambiguous" };
    case "full": return { ...base, kind: "failure", reason: "full" };
    case "rejected": return { ...base, kind: "failure" };
    case "transient": return { ...base, kind: "retry_failure" };
  }
  if (code === 200 && operationType === 1) {
    return { ...base, kind: "success" };
  }
  return { ...base, kind: "ambiguous" };
}

export function isPermanentFailure(action) {
  return action?.kind === "candidate_failed";
}
