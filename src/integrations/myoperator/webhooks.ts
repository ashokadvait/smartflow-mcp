import { z } from "zod";
import type { SmartFlowCall } from "../smartflow/types.js";
import {
  encodeMyOperatorRecordingRef,
  mapMyOperatorSearchLog,
  normalizeMyOperatorDirection,
  normalizeMyOperatorStatus,
  parseDurationToSeconds,
  parseMyOperatorTimestamp,
} from "./mappers.js";
import type { MyOperatorRawSearchLog } from "./types.js";

const WebhookV2AgentSchema = z
  .object({
    uuid: z.string().optional().nullable(),
    name: z.string().optional().nullable(),
    email: z.string().optional().nullable(),
    contact: z.string().optional().nullable(),
    extension: z.union([z.string(), z.number()]).optional().nullable(),
  })
  .passthrough();

const WebhookV2LegSchema = z
  .object({
    leg_index: z.number().optional(),
    type: z.string().optional().nullable(),
    agent: WebhookV2AgentSchema.optional().nullable(),
    department: z
      .object({
        id: z.string().optional().nullable(),
        name: z.string().optional().nullable(),
      })
      .passthrough()
      .optional()
      .nullable(),
    dial_status: z.string().optional().nullable(),
    result: z.string().optional().nullable(),
    talk_duration: z.union([z.number(), z.string()]).optional().nullable(),
    phone_number: z.string().optional().nullable(),
  })
  .passthrough();

const WebhookV2CommentSchema = z
  .object({
    id: z.string().optional().nullable(),
    content: z.string().optional().nullable(),
  })
  .passthrough();

const WebhookV2EnvelopeSchema = z
  .object({
    event_id: z.string().optional(),
    company_id: z.string().optional(),
    event_type: z.string().min(1),
    timestamp: z.union([z.string(), z.number()]).optional(),
    channel: z.string().optional(),
    direction: z.string().optional().nullable(),
    session_id: z.string().optional().nullable(),
    system_identifier: z.string().optional().nullable(),
    customer_identifier: z.string().optional().nullable(),
    payload: z.record(z.unknown()),
  })
  .passthrough();

export type ParsedMyOperatorWebhook =
  | { kind: "call"; eventType: string; eventId?: string; call: SmartFlowCall }
  | { kind: "disposition"; eventType: string; eventId?: string; externalId: string; disposition: string }
  | { kind: "ignored"; eventType: string; eventId?: string };

const CALL_FINAL_EVENTS = new Set(["call.summary", "call.end"]);

/**
 * Parses MyOperator Webhooks v2 (`call.summary`, `call.end`, `disposition`, and intermediate lifecycle events)
 * as well as legacy AfterCall webhooks (raw JSON or form-urlencoded `myoperator={...}`).
 */
export function parseMyOperatorWebhook(body: unknown): ParsedMyOperatorWebhook {
  let normalizedBody: unknown = body;

  // Legacy AfterCall form-urlencoded format: myoperator={...json...}
  if (
    body &&
    typeof body === "object" &&
    "myoperator" in body &&
    typeof (body as Record<string, unknown>).myoperator === "string"
  ) {
    const rawJson = (body as Record<string, unknown>).myoperator as string;
    normalizedBody = JSON.parse(rawJson);
  }

  // 1. Check Webhooks v2 envelope
  const v2 = WebhookV2EnvelopeSchema.safeParse(normalizedBody);
  if (v2.success) {
    const env = v2.data;
    const eventType = env.event_type.trim().toLowerCase();

    if (eventType === "disposition") {
      const payload = env.payload;
      const rawDispositions = Array.isArray(payload.dispositions) ? payload.dispositions : [];
      const dispNames = rawDispositions
        .map((d) => (d && typeof d === "object" && "name" in d ? String((d as { name?: unknown }).name ?? "").trim() : ""))
        .filter(Boolean);
      const rawComments = Array.isArray(payload.comments) ? payload.comments : [];
      const commentTexts = rawComments
        .map((c) => {
          const parsed = WebhookV2CommentSchema.safeParse(c);
          return parsed.success ? (parsed.data.content ?? "").trim() : "";
        })
        .filter(Boolean);

      const combined = [...dispNames, ...commentTexts].join(" | ");
      const externalId = String(env.session_id ?? payload.id ?? "").trim();
      if (!externalId || !combined) {
        return { kind: "ignored", eventType, eventId: env.event_id };
      }
      return {
        kind: "disposition",
        eventType,
        eventId: env.event_id,
        externalId,
        disposition: combined,
      };
    }

    if (!CALL_FINAL_EVENTS.has(eventType)) {
      return { kind: "ignored", eventType, eventId: env.event_id };
    }

    const p = env.payload;
    const externalId = String(p.id ?? env.session_id ?? "").trim();
    if (!externalId) {
      throw new Error(`MyOperator ${eventType} webhook missing payload.id / session_id`);
    }

    const legs = Array.isArray(p.legs)
      ? p.legs
          .map((l) => WebhookV2LegSchema.safeParse(l))
          .filter((r) => r.success)
          .map((r) => r.data)
      : [];

    // Pick primary agent leg (prefer answered/connected agent leg)
    const agentLegs = legs.filter((l) => l.agent || String(l.type ?? "").toLowerCase() === "agent");
    const primaryAgentLeg =
      agentLegs.find(
        (l) =>
          String(l.result ?? "").toLowerCase() === "answered" ||
          String(l.result ?? "").toLowerCase() === "connected" ||
          String(l.dial_status ?? "").toUpperCase() === "ANSWER"
      ) ?? agentLegs[0];

    const customerLeg = legs.find((l) => String(l.type ?? "").toLowerCase() === "customer");
    const talkSeconds =
      parseDurationToSeconds(primaryAgentLeg?.talk_duration) ??
      parseDurationToSeconds(customerLeg?.talk_duration);
    const durationSeconds = parseDurationToSeconds(p.duration);

    const status = normalizeMyOperatorStatus(p.status, talkSeconds);
    const direction = normalizeMyOperatorDirection(p.direction ?? env.direction ?? p.category);
    const startedAt = parseMyOperatorTimestamp(p.started_at ?? env.timestamp) ?? new Date();
    const endedAt = parseMyOperatorTimestamp(p.ended_at);

    const phone =
      (typeof p.customer_number === "string" && p.customer_number.trim()) ||
      (typeof env.customer_identifier === "string" && env.customer_identifier.trim()) ||
      customerLeg?.phone_number?.trim() ||
      undefined;

    const agent = primaryAgentLeg?.agent;
    const agentExternalId = agent?.uuid?.trim() || undefined;
    const agentName = agent?.name?.trim() || undefined;
    const agentEmail = agent?.email?.trim() || undefined;
    const agentNumber =
      agent?.contact?.trim() ||
      primaryAgentLeg?.phone_number?.trim() ||
      (agent?.extension !== undefined && agent?.extension !== null ? String(agent.extension).trim() : undefined) ||
      undefined;

    const recordingFilename =
      typeof p.recording_filename === "string" ? p.recording_filename : undefined;
    const recordingUrl =
      (typeof p.recording_url === "string" && p.recording_url.trim().startsWith("https://")
        ? p.recording_url.trim()
        : undefined) ?? encodeMyOperatorRecordingRef(recordingFilename);

    const hangupObj =
      p.hangup && typeof p.hangup === "object" ? (p.hangup as { cause?: unknown }) : undefined;
    const hangupCause =
      hangupObj?.cause !== undefined && hangupObj?.cause !== null ? String(hangupObj.cause) : undefined;

    const obdCampaign =
      p.obd_campaign && typeof p.obd_campaign === "object"
        ? (p.obd_campaign as { id?: unknown; job_id?: unknown })
        : undefined;
    const campaignId =
      primaryAgentLeg?.department?.name?.trim() ||
      (obdCampaign?.id ? String(obdCampaign.id) : undefined) ||
      undefined;

    const comments = Array.isArray(p.comments)
      ? p.comments
          .map((c) => {
            const parsed = WebhookV2CommentSchema.safeParse(c);
            return parsed.success ? (parsed.data.content ?? "").trim() : "";
          })
          .filter(Boolean)
          .join(" | ")
      : undefined;

    const call: SmartFlowCall = {
      externalId,
      smartfloUuid: env.session_id ? String(env.session_id) : undefined,
      agentExternalId,
      agentName,
      agentEmail,
      agentNumber,
      phone,
      status,
      rawStatus: typeof p.status === "string" ? p.status : undefined,
      direction,
      startedAt,
      endedAt,
      durationSeconds,
      answeredSeconds: status === "answered" ? (talkSeconds ?? durationSeconds) : talkSeconds,
      recordingUrl,
      disposition: comments || undefined,
      hangupCause,
      service: typeof p.category === "string" && p.category.trim() ? `myoperator:${p.category.trim()}` : "myoperator",
      campaignId,
    };

    return { kind: "call", eventType, eventId: env.event_id, call };
  }

  // 2. Fallback: Legacy AfterCall Webhook payload (_ai, _ci, _st, _dr, _fn, _ld...)
  if (normalizedBody && typeof normalizedBody === "object") {
    const raw = normalizedBody as MyOperatorRawSearchLog;
    if (raw._ai || raw.id || raw.unique_id || raw.call_id) {
      const call = mapMyOperatorSearchLog(raw);
      return { kind: "call", eventType: "aftercall.legacy", call };
    }
  }

  throw new Error("Unrecognized MyOperator webhook payload format.");
}
