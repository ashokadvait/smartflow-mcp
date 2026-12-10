import { MYOPERATOR_FILE_PREFIX } from "../telephony.js";
import type { NormalizedCallStatus, SmartFlowAgent, SmartFlowCall } from "../smartflow/types.js";
import type {
  MyOperatorRawAgentRef,
  MyOperatorRawLogDetail,
  MyOperatorRawSearchLog,
  MyOperatorRawUser,
} from "./types.js";

/**
 * Encodes a MyOperator recording filename so the recording pipeline resolves
 * a fresh temporary download URL via GET /recordings/link right before download.
 */
export function encodeMyOperatorRecordingRef(filenameOrUrl?: string | null): string | undefined {
  const trimmed = (filenameOrUrl ?? "").trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return trimmed;
  }
  if (trimmed.startsWith(MYOPERATOR_FILE_PREFIX)) {
    return trimmed;
  }
  return `${MYOPERATOR_FILE_PREFIX}${trimmed}`;
}

export function isMyOperatorRecordingRef(sourceUrl: string): boolean {
  return sourceUrl.startsWith(MYOPERATOR_FILE_PREFIX);
}

export function extractMyOperatorFilename(sourceUrl: string): string {
  return sourceUrl.startsWith(MYOPERATOR_FILE_PREFIX)
    ? sourceUrl.slice(MYOPERATOR_FILE_PREFIX.length).trim()
    : sourceUrl.trim();
}

export function parseDurationToSeconds(val: unknown): number | undefined {
  if (val === null || val === undefined || val === "") return undefined;
  if (typeof val === "number") {
    return Number.isFinite(val) ? Math.max(0, Math.round(val)) : undefined;
  }
  const str = String(val).trim();
  if (!str) return undefined;
  if (/^\d+(\.\d+)?$/.test(str)) {
    return Math.max(0, Math.round(Number(str)));
  }
  // HH:MM:SS or MM:SS
  const parts = str.split(":").map((p) => Number(p));
  if (parts.every((n) => Number.isFinite(n))) {
    if (parts.length === 3) {
      return Math.max(0, Math.round(parts[0]! * 3600 + parts[1]! * 60 + parts[2]!));
    }
    if (parts.length === 2) {
      return Math.max(0, Math.round(parts[0]! * 60 + parts[1]!));
    }
  }
  return undefined;
}

export function parseMyOperatorTimestamp(val: unknown): Date | undefined {
  if (val === null || val === undefined || val === "") return undefined;
  if (typeof val === "number" && Number.isFinite(val)) {
    // Distinguish Unix seconds (10 digits) vs milliseconds (13 digits)
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  const str = String(val).trim();
  if (!str) return undefined;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const num = Number(str);
    const ms = num > 1e12 ? num : num * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export function normalizeMyOperatorDirection(raw: unknown): "inbound" | "outbound" | undefined {
  if (raw === null || raw === undefined || raw === "") return undefined;
  const s = String(raw).trim().toLowerCase();
  if (
    s === "2" ||
    s.startsWith("out") ||
    s === "obd" ||
    s === "click" ||
    s === "oneway" ||
    s === "callback"
  ) {
    return "outbound";
  }
  if (s === "1" || s.startsWith("in")) return "inbound";
  return undefined;
}

export function normalizeMyOperatorStatus(
  rawStatus: unknown,
  answeredSeconds?: number
): NormalizedCallStatus {
  const s = String(rawStatus ?? "").trim().toLowerCase();
  if (
    s === "1" ||
    s === "bridged" ||
    s === "connected" ||
    s === "answered" ||
    s === "received" ||
    s === "answer" ||
    s === "completed"
  ) {
    return "answered";
  }
  if (
    s === "2" ||
    s === "missed" ||
    s === "voicemail" ||
    s === "unanswered" ||
    s === "no_answer" ||
    s === "no-answer" ||
    s === "cancel" ||
    s === "cancelled"
  ) {
    return "missed";
  }
  if (s === "3" || s === "failed" || s === "busy" || s === "rejected" || s === "congestion" || s === "error") {
    return "failed";
  }
  if (answeredSeconds && answeredSeconds > 0) {
    return "answered";
  }
  return "other";
}

function pickPrimaryLogDetail(details?: MyOperatorRawLogDetail[] | null): {
  detail?: MyOperatorRawLogDetail;
  agent?: MyOperatorRawAgentRef;
} {
  if (!Array.isArray(details) || details.length === 0) return {};

  const getAgents = (d?: MyOperatorRawLogDetail) =>
    Array.isArray(d?.received_by) && d.received_by.length > 0
      ? d.received_by
      : Array.isArray(d?._rr) && d._rr.length > 0
        ? d._rr
        : [];

  const answered = details.find(
    (d) =>
      String(d._ds ?? d.dial_status ?? "").toUpperCase() === "ANSWER" ||
      String(d._ac ?? d.action ?? "").toLowerCase() === "received" ||
      String(d._su ?? d.status ?? "") === "1"
  );
  const chosen = answered ?? details.find((d) => getAgents(d).length > 0) ?? details[0];
  const agent = getAgents(chosen)[0];
  return { detail: chosen, agent };
}

export function mapMyOperatorUser(raw: MyOperatorRawUser): SmartFlowAgent {
  const externalId = String(raw.uuid ?? raw.user_id ?? raw.email ?? "").trim();
  if (!externalId) {
    throw new Error("MyOperator user record missing uuid/user_id");
  }

  const name = raw.name?.trim() || raw.email?.trim() || `Agent ${externalId}`;
  const activeFlag = raw.is_active ?? raw.is_enabled;
  const active =
    activeFlag === undefined || activeFlag === null
      ? true
      : activeFlag === true ||
        activeFlag === 1 ||
        String(activeFlag).toLowerCase() === "1" ||
        String(activeFlag).toLowerCase() === "true";

  const agentNumber =
    (raw.contact_number ? String(raw.contact_number).trim() : "") ||
    (raw.extension !== undefined && raw.extension !== null ? String(raw.extension).trim() : "") ||
    undefined;

  return {
    externalId,
    name,
    email: raw.email?.trim() || undefined,
    agentNumber,
    active,
  };
}

export function mapMyOperatorSearchLog(rawInput: MyOperatorRawSearchLog): SmartFlowCall {
  const raw = rawInput._source ?? rawInput;

  const pmUid =
    (Array.isArray(raw._pm) ? raw._pm.find((p) => p?.ky === "ui" && p?.vl)?.vl : undefined) ??
    (Array.isArray(raw.additional_parameters)
      ? raw.additional_parameters.find((p) => (p?.key === "unique_id" || p?.ky === "ui") && (p?.value || p?.vl))
          ?.value ??
        raw.additional_parameters.find((p) => (p?.key === "unique_id" || p?.ky === "ui") && (p?.value || p?.vl))
          ?.vl
      : undefined);

  const externalId = String(
    raw.allcaller_id ?? raw._ai ?? raw.id ?? raw.unique_id ?? raw.call_id ?? pmUid ?? ""
  ).trim();
  if (!externalId) {
    throw new Error("MyOperator call log missing allcaller_id/_ai/id/unique_id");
  }

  const startedAt =
    parseMyOperatorTimestamp(raw._st ?? raw._ms ?? raw.start_time ?? raw._ts) ?? new Date();
  const endedAt = parseMyOperatorTimestamp(raw._et ?? raw.end_time);

  const durationSeconds =
    parseDurationToSeconds(raw._dr ?? raw.duration) ??
    (raw._drm !== undefined && raw._drm !== null && Number.isFinite(Number(raw._drm))
      ? Math.max(0, Math.round(Number(raw._drm) * 60))
      : undefined);

  const details = raw._ld ?? raw.log_details ?? undefined;
  const { detail, agent } = pickPrimaryLogDetail(details);
  const answeredSeconds = detail ? parseDurationToSeconds(detail._dr ?? detail.duration) : undefined;

  // Determine status: prefer log detail answer if top-level status is numeric/ambiguous
  const rawStatusVal = raw._su ?? raw.status;
  let status = normalizeMyOperatorStatus(rawStatusVal, answeredSeconds);
  if (
    status !== "answered" &&
    detail &&
    (String(detail._ds ?? detail.dial_status ?? "").toUpperCase() === "ANSWER" ||
      String(detail._ac ?? detail.action ?? "").toLowerCase() === "received")
  ) {
    status = "answered";
  }

  const direction = normalizeMyOperatorDirection(raw._ev ?? raw.direction ?? raw.event);

  const phone =
    (raw._cl ? String(raw._cl).trim() : "") ||
    (raw._cr ? String(raw._cr).trim() : "") ||
    (raw.customer_number ? String(raw.customer_number).trim() : "") ||
    (raw.caller_number ? String(raw.caller_number).trim() : "") ||
    (raw.caller_number_raw ? String(raw.caller_number_raw).trim() : "") ||
    undefined;

  const agentExternalId =
    agent?.uuid
      ? String(agent.uuid).trim()
      : agent?.user_id !== undefined && agent?.user_id !== null
        ? String(agent.user_id).trim()
        : agent?._id !== undefined && agent?._id !== null
          ? String(agent._id).trim()
          : agent?.id !== undefined && agent?.id !== null
            ? String(agent.id).trim()
            : undefined;
  const agentName = (agent?._na ?? agent?.name)?.trim() || undefined;
  const agentEmail = (agent?._em ?? agent?.email)?.trim() || undefined;
  const agentNumber =
    (agent?._nr ??
      agent?._ct ??
      agent?.contact ??
      agent?.contact_number ??
      agent?.contact_number_raw ??
      agent?._ex ??
      agent?.extension)
      ? String(
          agent?._nr ??
            agent?._ct ??
            agent?.contact ??
            agent?.contact_number ??
            agent?.contact_number_raw ??
            agent?._ex ??
            agent?.extension
        ).trim()
      : undefined;

  // Always prefer `filename` (`myoperator-file:<filename>`) over `fileurl`, because
  // `fileurl` (app.myoperator.com) is login-gated (403), whereas `filename` resolves via
  // GET /recordings/link to a direct signed S3 audio/mpeg URL.
  const recordingUrl =
    encodeMyOperatorRecordingRef(raw._fn ?? raw.filename ?? raw.recording_filename) ??
    (raw.recording_url && String(raw.recording_url).trim().startsWith("https://")
      ? String(raw.recording_url).trim()
      : undefined) ??
    (raw._fu && String(raw._fu).trim().startsWith("https://") ? String(raw._fu).trim() : undefined) ??
    (raw.file_url && String(raw.file_url).trim().startsWith("https://")
      ? String(raw.file_url).trim()
      : undefined);

  const rawComments = raw._cn ?? raw.comments;
  const comments = Array.isArray(rawComments)
    ? rawComments
        .map((c) => (typeof c === "string" ? c : c?.comment ?? c?.content ?? ""))
        .map((s) => s.trim())
        .filter(Boolean)
        .join(" | ")
    : undefined;

  const disposition = raw.disposition?.trim() || comments || undefined;
  const campaignId = (raw._dn ?? raw.department_name)?.trim() || undefined;
  const leadName = raw.caller_name?.trim() || undefined;

  return {
    externalId,
    smartfloUuid: pmUid ? String(pmUid) : undefined,
    agentExternalId: agentExternalId || undefined,
    agentName,
    agentEmail,
    agentNumber,
    leadName,
    phone,
    status,
    rawStatus: rawStatusVal !== undefined && rawStatusVal !== null ? String(rawStatusVal) : undefined,
    direction,
    startedAt,
    endedAt,
    durationSeconds,
    answeredSeconds: status === "answered" ? (answeredSeconds ?? durationSeconds) : answeredSeconds,
    recordingUrl,
    disposition,
    service: "myoperator",
    campaignId,
  };
}
