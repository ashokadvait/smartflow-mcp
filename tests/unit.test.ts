import { describe, expect, it } from "vitest";
import {
  encodeMyOperatorRecordingRef,
  extractMyOperatorFilename,
  isMyOperatorRecordingRef,
  mapMyOperatorSearchLog,
  mapMyOperatorUser,
} from "../src/integrations/myoperator/mappers.js";
import { parseMyOperatorWebhook } from "../src/integrations/myoperator/webhooks.js";
import { mapSmartfloCallRecord, mapSmartfloUser, normalizeCallStatus } from "../src/integrations/smartflow/mappers.js";
import { parseSmartfloWebhook } from "../src/integrations/smartflow/webhooks.js";
import { validateRecordingUrl } from "../src/pipeline/recording.pipeline.js";
import { PRAANA_VAIDYA_KNOWLEDGE_BASE, PRAANA_VAIDYA_WHISPER_PROMPT } from "../src/prompts/business-knowledge.js";
import { buildCallAnalysisPrompt, CALL_ANALYSIS_PROMPT_VERSION } from "../src/prompts/call-analysis.prompt.js";
import {
  calculateLeadPriorityScore,
  CallAnalysisSchema,
  computeRubricScore,
  type CallAnalysis,
} from "../src/providers/types.js";
import { formatForSmartfloQuery, getDayBoundsUtc, parseSmartfloTimestamp, validateDateRange } from "../src/utils/dates.js";
import { decryptSecret, encryptSecret, hashPhone, maskPhone, redactParameters } from "../src/utils/pii.js";
import { generateRawApiKey, hashApiKey, normalizeSlug, toSafeAccountSummary } from "../src/services/account.service.js";
import { buildDateChunks, interleaveFairlyByTenant } from "../src/services/backfill.service.js";
import {
  canAnalyzeWithTokenReserve,
  classifyRateLimitError,
} from "../src/services/quota.service.js";

describe("Date & Timezone utilities", () => {
  it("parses Smartflo IST timestamp to exact UTC Date", () => {
    const dt = parseSmartfloTimestamp("2026-11-20", "11:52:14", "Asia/Kolkata");
    expect(dt?.toISOString()).toBe("2026-11-20T06:22:14.000Z");
  });

  it("computes IST day boundaries in UTC", () => {
    const { from, to } = getDayBoundsUtc("2026-11-20", "Asia/Kolkata");
    expect(from.toISOString()).toBe("2026-11-19T18:30:00.000Z");
    expect(to.toISOString()).toBe("2026-11-20T18:30:00.000Z");
    expect(formatForSmartfloQuery(from, "Asia/Kolkata")).toBe("2026-11-20 00:00:00");
  });

  it("rejects inverted or oversized date ranges", () => {
    expect(() => validateDateRange("2026-11-20T00:00:00Z", "2026-11-19T00:00:00Z")).toThrow();
    expect(() => validateDateRange("2026-01-01T00:00:00Z", "2026-06-01T00:00:00Z", 90)).toThrow();
  });
});

describe("PII encryption, HMAC hashing & masking", () => {
  it("round-trips AES-256-GCM encryption", () => {
    const secret = "https://cloudphone.tatateleservices.com/file/recording?callId=123&token=abc";
    const enc = encryptSecret(secret);
    expect(enc).not.toContain("cloudphone");
    expect(decryptSecret(enc)).toBe(secret);
  });

  it("produces deterministic HMAC phone hash across formats", () => {
    expect(hashPhone("+91-98765 43210")).toBe(hashPhone("919876543210"));
    expect(maskPhone("+91-98765 43210")).toBe("********3210");
  });

  it("redacts sensitive parameters for audit logs", () => {
    const redacted = redactParameters({
      callId: "abc",
      apiKey: "secret-key",
      nested: { token: "xyz", limit: 10 },
    });
    expect(redacted).toEqual({
      callId: "abc",
      apiKey: "[REDACTED]",
      nested: { token: "[REDACTED]", limit: 10 },
    });
  });
});

describe("Smartflo mappers & webhooks", () => {
  it("maps Smartflo CDR record including answered_seconds and recording_url", () => {
    const mapped = mapSmartfloCallRecord({
      id: "663c6bc92b66f80b611f8f40",
      call_id: "1715235734.129662",
      uuid: "48e0d4fbe3ad9",
      direction: "inbound",
      status: "answered",
      recording_url: "https://cloudphone.tatateleservices.com/file/recording?callId=1715235734.129662&type=rec&token=tok",
      service: "Dialer",
      date: "2026-11-20",
      time: "11:52:14",
      end_stamp: "2026-11-20 11:53:02",
      call_duration: 60,
      answered_seconds: 48,
      agent_number: "Extension-06047530219",
      client_number: "919650134255",
    });

    expect(mapped.externalId).toBe("663c6bc92b66f80b611f8f40");
    expect(mapped.status).toBe("answered");
    expect(mapped.durationSeconds).toBe(60);
    expect(mapped.answeredSeconds).toBe(48);
    expect(mapped.phone).toBe("919650134255");
    expect(mapped.startedAt.toISOString()).toBe("2026-11-20T06:22:14.000Z");
  });

  it("maps Smartflo user and webhook payload", () => {
    const agent = mapSmartfloUser({ id: 42, name: "Priya", email: "priya@example.com", user_status: true });
    expect(agent).toEqual({
      externalId: "42",
      name: "Priya",
      email: "priya@example.com",
      agentNumber: undefined,
      active: true,
    });

    const { call } = parseSmartfloWebhook({
      uuid: "wh-1",
      answered: true,
      direction: "outbound",
      call_to_number: "919876543210",
      answered_agent_email: "priya@example.com",
    });
    expect(call.externalId).toBe("wh-1");
    expect(call.status).toBe("answered");
    expect(normalizeCallStatus("no-answer")).toBe("missed");
  });
});

describe("SSRF recording URL validation", () => {
  it("allows Smartflo media host and blocks arbitrary hosts", () => {
    expect(() =>
      validateRecordingUrl("https://cloudphone.tatateleservices.com/file/recording?callId=1&token=x")
    ).not.toThrow();
    expect(() => validateRecordingUrl("http://169.254.169.254/latest/meta-data/")).toThrow();
    expect(() => validateRecordingUrl("https://evil.example.com/audio.mp3")).toThrow();
  });
});

describe("Rubric scoring & Lead priority score", () => {
  const sampleAnalysis: CallAnalysis = CallAnalysisSchema.parse({
    summary: "Customer asked for pricing and requested a demo tomorrow.",
    customerIntent: "high",
    leadTemperature: "hot",
    sentiment: "positive",
    callOutcome: "interested",
    signals: {
      requestedPricing: true,
      requestedCallback: false,
      mentionedPurchaseTimeline: true,
      requestedDemoOrAppointment: true,
      explicitRejection: false,
    },
    objections: [{ category: "price", description: "Asked for discount", evidence: "Can you reduce the fee?" }],
    agentEvaluation: {
      introduction: 9,
      discovery: 13,
      productKnowledge: 14,
      explanation: 12,
      listening: 13,
      objectionHandling: 11,
      nextStep: 8,
      professionalism: 5,
      strengths: ["Clear product explanation"],
      weaknesses: ["Could probe budget earlier"],
    },
    followUp: {
      required: true,
      suggestedDate: "2026-11-21T10:00:00+05:30",
      reason: "Demo requested",
      action: "Send calendar invite",
    },
    conversionProbability: 72,
    evidence: [{ claim: "Requested demo", quote: "Let's do a demo tomorrow at 10 AM", timestampStart: 45 }],
  });

  it("computes deterministic rubric total", () => {
    expect(computeRubricScore(sampleAnalysis.agentEvaluation)).toBe(85);
  });

  it("computes deterministic rule-based lead priority score clamped to 0-100", () => {
    expect(calculateLeadPriorityScore(sampleAnalysis)).toBe(95);
    expect(
      calculateLeadPriorityScore({
        ...sampleAnalysis,
        customerIntent: "low",
        callOutcome: "not_interested",
        signals: {
          requestedPricing: false,
          requestedCallback: false,
          mentionedPurchaseTimeline: false,
          requestedDemoOrAppointment: false,
          explicitRejection: true,
        },
      })
    ).toBe(0);
  });
});

describe("Praana Vaidya Whisper prompt & Business Knowledge Base", () => {
  it("keeps Whisper prompt concise without duplicate brand names", () => {
    const terms = PRAANA_VAIDYA_WHISPER_PROMPT.split(",").map((t) => t.trim());
    expect(terms.filter((t) => t === "Praana Vaidya")).toHaveLength(1);
    expect(PRAANA_VAIDYA_WHISPER_PROMPT).toContain("Panchakarma");
    expect(PRAANA_VAIDYA_WHISPER_PROMPT).toContain("Dr. Chethan Upadhyaya");
    expect(PRAANA_VAIDYA_WHISPER_PROMPT.length).toBeLessThan(900);
  });

  it("injects business knowledge separately from untrusted transcript", () => {
    const prompt = buildCallAnalysisPrompt("Hello from Praana Vaidya", {
      callId: "call-1",
      agentName: "Priya",
      department: "Online Consultation",
      callDate: "2026-11-24T10:00:00Z",
    });

    expect(CALL_ANALYSIS_PROMPT_VERSION).toBe("call-analysis-v2");
    expect(prompt).toContain("<business_knowledge>");
    expect(prompt).toContain(PRAANA_VAIDYA_KNOWLEDGE_BASE.business.name);
    expect(prompt).toContain("Department/Campaign: Online Consultation");
    expect(prompt).toContain("<transcript>\nHello from Praana Vaidya\n</transcript>");
  });

  it("parses extended v2 analysis fields with compliance and missed opportunities", () => {
    const parsed = CallAnalysisSchema.parse({
      summary: "Patient asked about Home Panchakarma for joint pain.",
      customerIntent: "high",
      leadTemperature: "hot",
      sentiment: "positive",
      callOutcome: "callback_requested",
      signals: {
        requestedPricing: true,
        requestedCallback: true,
        mentionedPurchaseTimeline: false,
        requestedDemoOrAppointment: true,
        explicitRejection: false,
      },
      objections: [
        {
          category: "travel",
          description: "Cannot visit hospital",
          evidence: "I cannot travel to the clinic",
          agentResponse: "Mentioned Home Panchakarma",
          improvement: "Also explain live online doctor support",
        },
      ],
      productKnowledgeCheck: {
        status: "correct",
        correctInformation: ["Home Panchakarma available"],
        incorrectInformation: [],
        missingInformation: ["App Based Panchakarma"],
      },
      missedOpportunities: [
        {
          opportunity: "Mention No-cost EMI",
          reason: "Patient asked about affordability",
          suggestedAction: "Inform patient that no-cost EMI options are available",
        },
      ],
      compliance: {
        riskLevel: "high",
        violations: ["Guaranteed 100% cure"],
        medicalClaims: ["This will cure your arthritis completely"],
        requiresHumanReview: true,
      },
      agentEvaluation: {
        introduction: 8,
        discovery: 12,
        productKnowledge: 13,
        explanation: 12,
        listening: 13,
        objectionHandling: 11,
        nextStep: 8,
        professionalism: 4,
        strengths: ["Suggested Home Panchakarma"],
        weaknesses: ["Made unsupported cure claim"],
      },
      followUp: {
        required: true,
        suggestedDate: null,
        reason: "Patient requested callback after consulting family",
        action: "Call back to schedule online consultation",
      },
      conversionProbability: 65,
      evidence: [
        {
          claim: "Unsupported cure claim",
          quote: "This will cure your arthritis completely",
          timestampStart: 32,
        },
      ],
    });

    expect(parsed.compliance.requiresHumanReview).toBe(true);
    expect(parsed.compliance.riskLevel).toBe("high");
    expect(parsed.missedOpportunities).toHaveLength(1);
    expect(parsed.productKnowledgeCheck?.status).toBe("correct");
  });
});

describe("Multi-account helpers & API key generation", () => {
  it("normalizes account slugs and rejects invalid ones", () => {
    expect(normalizeSlug("Acme Sales Team")).toBe("acme-sales-team");
    expect(normalizeSlug("  branch_01  ")).toBe("branch_01");
    expect(() => normalizeSlug("a")).toThrow();
  });

  it("generates distinct prefixed API keys with matching SHA-256 hashes", () => {
    const adminKey = generateRawApiKey("admin");
    const tenantKey = generateRawApiKey("tenant");

    expect(adminKey.rawKey.startsWith("sf_adm_")).toBe(true);
    expect(tenantKey.rawKey.startsWith("sf_acc_")).toBe(true);
    expect(adminKey.hash).toBe(hashApiKey(adminKey.rawKey));
    expect(tenantKey.hash).toBe(hashApiKey(tenantKey.rawKey));
    expect(adminKey.hash).not.toBe(tenantKey.hash);
  });

  it("returns safe account summary without exposing encrypted credentials", () => {
    const now = new Date();
    const summary = toSafeAccountSummary({
      id: "11111111-1111-1111-1111-111111111111",
      name: "Acme Sales",
      slug: "acme-sales",
      timezone: "Asia/Kolkata",
      active: true,
      provider: "smartflo",
      smartfloBaseUrl: "https://api-smartflo.tatateleservices.com/v1",
      smartfloApiKeyEncrypted: "iv:tag:ciphertext",
      smartfloEmailEncrypted: null,
      smartfloPasswordEncrypted: null,
      smartfloWebhookSecretEncrypted: "iv:tag:secret",
      myoperatorBaseUrl: null,
      myoperatorApiTokenEncrypted: null,
      myoperatorCompanyId: null,
      myoperatorWebhookSecretEncrypted: null,
      createdAt: now,
      updatedAt: now,
    });

    expect(summary.provider).toBe("smartflo");
    expect(summary.hasSmartfloCredentials).toBe(true);
    expect(summary.hasCredentials).toBe(true);
    expect(summary.hasWebhookSecret).toBe(true);
    expect(JSON.stringify(summary)).not.toContain("ciphertext");
    expect(JSON.stringify(summary)).not.toContain("iv:tag");

    const myopSummary = toSafeAccountSummary({
      id: "22222222-2222-2222-2222-222222222222",
      name: "Beta Clinic",
      slug: "beta-clinic",
      timezone: "Asia/Kolkata",
      active: true,
      provider: "myoperator",
      smartfloBaseUrl: null,
      smartfloApiKeyEncrypted: null,
      smartfloEmailEncrypted: null,
      smartfloPasswordEncrypted: null,
      smartfloWebhookSecretEncrypted: null,
      myoperatorBaseUrl: "https://developers.myoperator.co",
      myoperatorApiTokenEncrypted: "iv:tag:myopsecret",
      myoperatorCompanyId: "6836cad944e39380",
      myoperatorWebhookSecretEncrypted: "iv:tag:whsecret",
      createdAt: now,
      updatedAt: now,
    });

    expect(myopSummary.provider).toBe("myoperator");
    expect(myopSummary.hasMyoperatorCredentials).toBe(true);
    expect(myopSummary.hasCredentials).toBe(true);
    expect(myopSummary.hasWebhookSecret).toBe(true);
    expect(myopSummary.myoperatorCompanyId).toBe("6836cad944e39380");
    expect(JSON.stringify(myopSummary)).not.toContain("myopsecret");
    expect(JSON.stringify(myopSummary)).not.toContain("whsecret");
  });
});

describe("Backfill chunking & rate-limit classification", () => {
  it("splits a date range into bounded chunks in newest-first or oldest-first order", () => {
    const from = new Date("2026-06-01T00:00:00Z");
    const to = new Date("2026-06-22T00:00:00Z");
    const newestFirst = buildDateChunks(from, to, 7, "newest");
    expect(newestFirst).toHaveLength(3);
    expect(newestFirst[0]!.to.toISOString()).toBe("2026-06-22T00:00:00.000Z");
    expect(newestFirst[2]!.from.toISOString()).toBe("2026-06-01T00:00:00.000Z");

    const oldestFirst = buildDateChunks(from, to, 7, "oldest");
    expect(oldestFirst[0]!.from.toISOString()).toBe("2026-06-01T00:00:00.000Z");
    expect(oldestFirst[2]!.to.toISOString()).toBe("2026-06-22T00:00:00.000Z");
  });

  it("classifies Groq 429 minute, hourly, and daily limits accurately", () => {
    const daily = classifyRateLimitError({
      status: 429,
      message: "Rate limit reached for model whisper-large-v3-turbo: audio seconds per day (ASPD). Please try again in 3h12m10s.",
    });
    expect(daily.kind).toBe("daily_limit");

    const hourly = classifyRateLimitError({
      status: 429,
      message: "Rate limit reached: audio seconds per hour. Please try again in 24m10s.",
    });
    expect(hourly.kind).toBe("hourly_limit");

    const minute = classifyRateLimitError({
      status: 429,
      message: "Rate limit reached: requests per minute. Please try again in 8.5s.",
    });
    expect(minute.kind).toBe("minute_limit");
    expect(minute.retryAfterMs).toBeGreaterThanOrEqual(8500);

    const normal = classifyRateLimitError(new Error("Network timeout"));
    expect(normal.kind).toBe("none");
  });

  it("interleaves pending calls fairly round-robin across organizations and spills over when one finishes", () => {
    const orgA = ["a1", "a2", "a3", "a4", "a5"];
    const orgB = ["b1", "b2"];
    const interleaved = interleaveFairlyByTenant([orgA, orgB], 6);
    expect(interleaved).toEqual(["a1", "b1", "a2", "b2", "a3", "a4"]);
    expect(interleaveFairlyByTenant([orgA, orgB], 0)).toEqual([]);
    expect(interleaveFairlyByTenant([], 10)).toEqual([]);
  });
});

describe("MyOperator mappers, webhooks & recording URL validation", () => {
  it("maps MyOperator Get Users payload to normalized agent", () => {
    const agent = mapMyOperatorUser({
      user_id: "666666666666",
      uuid: "777777777777",
      company_id: "61eaa7ed83906838",
      name: "Priya Sharma",
      email: "priya@clinic.in",
      extension: "14",
      contact_number: "+919876543210",
      is_active: "1",
      is_enabled: "1",
    });

    expect(agent).toEqual({
      externalId: "777777777777",
      name: "Priya Sharma",
      email: "priya@clinic.in",
      agentNumber: "+919876543210",
      active: true,
    });
  });

  it("maps compact MyOperator Search Log / AfterCall record with recording filename ref", () => {
    const call = mapMyOperatorSearchLog({
      _source: {
        _ai: "5db94c34447d2410",
        _cl: "+919999999999",
        _st: 1766492465,
        _et: 1766492508,
        _dr: "00:00:43",
        _ev: 1,
        _su: 1,
        _fn: "abc123-v2.mp3",
        _dn: "Sales",
        _pm: [{ ky: "ui", vl: "s4.1766492465.1359" }],
        _ld: [
          {
            _rr: [{ _id: "5d45a342eab18943", _na: "Agent 1", _em: "a1@clinic.in", _nr: "+919876500001" }],
            _ds: "ANSWER",
            _dr: "00:00:35",
            _ac: "received",
          },
        ],
      },
    });

    expect(call.externalId).toBe("5db94c34447d2410");
    expect(call.smartfloUuid).toBe("s4.1766492465.1359");
    expect(call.status).toBe("answered");
    expect(call.direction).toBe("inbound");
    expect(call.durationSeconds).toBe(43);
    expect(call.answeredSeconds).toBe(35);
    expect(call.agentExternalId).toBe("5d45a342eab18943");
    expect(call.agentName).toBe("Agent 1");
    expect(call.campaignId).toBe("Sales");
    expect(call.recordingUrl).toBe("myoperator-file:abc123-v2.mp3");
    expect(isMyOperatorRecordingRef(call.recordingUrl!)).toBe(true);
    expect(extractMyOperatorFilename(call.recordingUrl!)).toBe("abc123-v2.mp3");
    expect(encodeMyOperatorRecordingRef("https://recordings.myoperator.co/a.mp3")).toBe(
      "https://recordings.myoperator.co/a.mp3"
    );

    // Live POST /search schema with allcaller_id, received_by, and login-gated fileurl
    const liveCall = mapMyOperatorSearchLog({
      _source: {
        allcaller_id: "606d214005e39d6db975014a2253a876",
        caller_number: "+919876543210",
        start_time: 1796898692,
        end_time: 1796898733,
        duration: "00:00:41",
        event: 1,
        status: 1,
        filename: "8e4e029dc80c-v2.mp3",
        fileurl: "https://app.myoperator.com/panel/login-gated.mp3",
        department_name: "Support",
        additional_parameters: [{ key: "unique_id", value: "cb1.1796898692.1" }],
        log_details: [
          {
            _ds: "ANSWER",
            action: "received",
            status: "1",
            duration: "00:00:24",
            received_by: [
              {
                user_id: "usr-42",
                name: "Support Rep",
                email: "rep@gutcare.in",
                contact_number: "+919111122222",
              },
            ],
          },
        ],
      },
    });
    expect(liveCall.externalId).toBe("606d214005e39d6db975014a2253a876");
    expect(liveCall.smartfloUuid).toBe("cb1.1796898692.1");
    expect(liveCall.agentExternalId).toBe("usr-42");
    expect(liveCall.agentName).toBe("Support Rep");
    expect(liveCall.answeredSeconds).toBe(24);
    expect(liveCall.campaignId).toBe("Support");
    expect(liveCall.recordingUrl).toBe("myoperator-file:8e4e029dc80c-v2.mp3");
  });

  it("parses MyOperator Webhook v2 call.summary, disposition, and ignores intermediate events", () => {
    const summaryParsed = parseMyOperatorWebhook({
      company_id: "6836cad944e39380",
      event_id: "evt-1",
      event_type: "call.summary",
      timestamp: "2026-04-09T12:05:51Z",
      channel: "call",
      direction: "outgoing",
      session_id: "cm3.1777014573.696689",
      customer_identifier: "+911234567890",
      payload: {
        id: "cm3.1777014573.696689",
        direction: "outgoing",
        customer_number: "+911234567890",
        status: "bridged",
        started_at: "2026-04-09T12:05:14+00:00",
        ended_at: "2026-04-09T12:05:51+00:00",
        category: "obd",
        duration: 37,
        recording_filename: "rec-999-v2.mp3",
        legs: [
          {
            leg_index: 1,
            type: "agent",
            result: "connected",
            talk_duration: 28,
            department: { id: "d1", name: "Bengaluru" },
            agent: {
              uuid: "6836cad947bcc605",
              name: "Ravi",
              email: "ravi@clinic.in",
              contact: "+919876543210",
              extension: "10",
            },
          },
        ],
        comments: [{ id: "c1", content: "Interested in consultation" }],
      },
    });

    expect(summaryParsed.kind).toBe("call");
    if (summaryParsed.kind === "call") {
      expect(summaryParsed.call.externalId).toBe("cm3.1777014573.696689");
      expect(summaryParsed.call.status).toBe("answered");
      expect(summaryParsed.call.direction).toBe("outbound");
      expect(summaryParsed.call.agentExternalId).toBe("6836cad947bcc605");
      expect(summaryParsed.call.agentName).toBe("Ravi");
      expect(summaryParsed.call.campaignId).toBe("Bengaluru");
      expect(summaryParsed.call.answeredSeconds).toBe(28);
      expect(summaryParsed.call.recordingUrl).toBe("myoperator-file:rec-999-v2.mp3");
      expect(summaryParsed.call.disposition).toBe("Interested in consultation");
    }

    const dispParsed = parseMyOperatorWebhook({
      event_id: "evt-2",
      event_type: "disposition",
      session_id: "cm3.1777014573.696689",
      payload: {
        dispositions: [{ type: 1, name: "Callback Scheduled" }],
        comments: [{ content: "Call tomorrow 11am" }],
      },
    });
    expect(dispParsed.kind).toBe("disposition");
    if (dispParsed.kind === "disposition") {
      expect(dispParsed.externalId).toBe("cm3.1777014573.696689");
      expect(dispParsed.disposition).toBe("Callback Scheduled | Call tomorrow 11am");
    }

    const ignored = parseMyOperatorWebhook({
      event_id: "evt-3",
      event_type: "call.initiated",
      session_id: "cm3.1",
      payload: {},
    });
    expect(ignored.kind).toBe("ignored");

    const legacyForm = parseMyOperatorWebhook({
      myoperator: JSON.stringify({
        _ai: "legacy-123",
        _cl: "+919999988888",
        _st: 1766492465,
        _dr: "00:01:05",
        _ev: 1,
        _su: 2,
      }),
    });
    expect(legacyForm.kind).toBe("call");
    if (legacyForm.kind === "call") {
      expect(legacyForm.call.externalId).toBe("legacy-123");
      expect(legacyForm.call.status).toBe("missed");
      expect(legacyForm.call.durationSeconds).toBe(65);
    }
  });

  it("allows MyOperator HTTPS recording hosts and rejects unsafe hosts", () => {
    expect(
      validateRecordingUrl("https://recordings.myoperator.co/company123/file.mp3").hostname
    ).toBe("recordings.myoperator.co");
    expect(
      validateRecordingUrl("https://myop-bucket.s3.ap-south-1.amazonaws.com/file.mp3").hostname
    ).toBe("myop-bucket.s3.ap-south-1.amazonaws.com");
    expect(() => validateRecordingUrl("http://recordings.myoperator.co/file.mp3")).toThrow();
    expect(() => validateRecordingUrl("https://evil.example.com/file.mp3")).toThrow();
  });
});

describe("Analysis token reserve for live vs historical calls", () => {
  it("allows live calls to use reserved tokens, while stopping historical calls at the reserve", () => {
    // 190k limit, 120k live reserve, 4k per analysis -> 70k available for old calls
    expect(
      canAnalyzeWithTokenReserve({
        remainingAnalysisTokens: 124000,
        estimatedTokensPerAnalysis: 4000,
        liveReserveTokens: 120000,
        isLiveCall: false,
      })
    ).toBe(true);

    // At 122k remaining, consuming 4k would dip below 120k reserve -> blocked for old calls
    expect(
      canAnalyzeWithTokenReserve({
        remainingAnalysisTokens: 122000,
        estimatedTokensPerAnalysis: 4000,
        liveReserveTokens: 120000,
        isLiveCall: false,
      })
    ).toBe(false);

    // Live calls can still use the reserved 120k pool down to 4k remaining
    expect(
      canAnalyzeWithTokenReserve({
        remainingAnalysisTokens: 122000,
        estimatedTokensPerAnalysis: 4000,
        liveReserveTokens: 120000,
        isLiveCall: true,
      })
    ).toBe(true);

    // Neither live nor historical can run when fewer than 1 call's tokens remain
    expect(
      canAnalyzeWithTokenReserve({
        remainingAnalysisTokens: 3500,
        estimatedTokensPerAnalysis: 4000,
        liveReserveTokens: 120000,
        isLiveCall: true,
      })
    ).toBe(false);
  });
});

