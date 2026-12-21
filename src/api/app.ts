import crypto from "node:crypto";
import { waitUntil } from "@vercel/functions";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  getAgentPerformance,
  getCallDetails,
  getCallTranscript,
  getConversionFunnel,
  getDailyCallReport,
  getDepartments,
  searchCalls,
} from "../analytics/analytics.service.js";
import { env } from "../config/env.js";
import { db, getOrCreateDefaultTenant } from "../db/client.js";
import { callAnalyses, calls, recordings, syncLogs } from "../db/schema/index.js";
import { parseMyOperatorWebhook } from "../integrations/myoperator/webhooks.js";
import { parseSmartfloWebhook } from "../integrations/smartflow/webhooks.js";
import { createMcpServer } from "../mcp/server.js";
import { analyzeCallTranscript } from "../pipeline/analysis.pipeline.js";
import { transcribeCallRecording } from "../pipeline/transcription.pipeline.js";
import { getSafeProviderMetadata } from "../providers/registry.js";
import { createQueues } from "../queue/queues.js";
import {
  authenticateApiKey,
  createAccount,
  createApiKeyRecord,
  getAccountCredentialsForEdit,
  getTenantByIdentifier,
  getTelephonyClientForTenant,
  getWebhookSecretForTenant,
  listAccessibleAccounts,
  listAllAccounts,
  listApiKeyRecords,
  listSyncableTenants,
  resolveTenantForContext,
  revealApiKeyRecord,
  revokeApiKeyRecord,
  updateAccount,
  type AuthContext,
} from "../services/account.service.js";
import { askCallAnalytics } from "../services/ask-analytics.service.js";
import { recordToolAudit } from "../services/audit.service.js";
import { getBackfillProgressStatus, runDailyBatchWorkerPool } from "../services/backfill.service.js";
import {
  canAnalyzeWithTokenReserve,
  classifyRateLimitError,
  getDailyQuotaStatus,
} from "../services/quota.service.js";
import { generateFullDailyReport } from "../services/report.service.js";
import { syncCallsWindow, upsertNormalizedCall } from "../services/sync.service.js";
import { DASHBOARD_HTML } from "../ui/dashboard-html.js";
import { getTodayYmd, validateDateRange } from "../utils/dates.js";
import { AppError, ForbiddenError, NotFoundError, UnauthorizedError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

const requestAuthMap = new WeakMap<FastifyRequest, AuthContext>();

function extractApiKeyToken(req: FastifyRequest): string {
  const header = req.headers.authorization ?? "";
  if (header.startsWith("Bearer ")) {
    return header.slice(7).trim();
  }
  return String(req.headers["x-api-key"] ?? "").trim();
}

function getAuthContext(req: FastifyRequest): AuthContext {
  const ctx = requestAuthMap.get(req);
  if (!ctx) {
    throw new UnauthorizedError("Unauthenticated request.");
  }
  return ctx;
}

function extractRequestedAccount(req: FastifyRequest): string | undefined {
  const query = req.query as Record<string, unknown> | undefined;
  const fromQuery = typeof query?.account === "string" ? query.account : undefined;
  const fromHeader = typeof req.headers["x-account"] === "string" ? req.headers["x-account"] : undefined;
  return fromQuery || fromHeader;
}

async function requireApiKey(req: FastifyRequest, _reply: FastifyReply) {
  const token = extractApiKeyToken(req);
  const auth = await authenticateApiKey(token);
  requestAuthMap.set(req, auth);
}

async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  await requireApiKey(req, reply);
  const auth = getAuthContext(req);
  if (auth.role !== "admin") {
    throw new ForbiddenError("Admin API key required for this endpoint.");
  }
}

function safeSecretEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function requireCronAuth(req: FastifyRequest, reply: FastifyReply) {
  if (env.CRON_SECRET) {
    const headerSecret = String(req.headers["x-cron-secret"] ?? "").trim();
    const bearerSecret = extractApiKeyToken(req);
    if (
      safeSecretEquals(headerSecret, env.CRON_SECRET) ||
      safeSecretEquals(bearerSecret, env.CRON_SECRET)
    ) {
      return;
    }
  }
  await requireAdmin(req, reply);
}

export function buildApp() {
  const app = Fastify({ logger: false });

  // Accept form-encoded POST bodies (default from cron-job.org) and empty JSON bodies without 415/400 errors
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => {
      try {
        const raw = typeof body === "string" ? body : body.toString("utf8");
        done(null, raw ? Object.fromEntries(new URLSearchParams(raw)) : {});
      } catch (err) {
        done(err as Error, undefined);
      }
    }
  );
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const raw = (typeof body === "string" ? body : body.toString("utf8")).trim();
    if (!raw) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.addHook("onResponse", async (req, reply) => {
    logger.info(
      {
        method: req.method,
        url: req.url,
        statusCode: reply.statusCode,
        responseTimeMs: Math.round(reply.elapsedTime),
      },
      "HTTP request"
    );
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ error: err.message, code: err.code });
    }
    if (err instanceof z.ZodError) {
      return reply.status(400).send({ error: "Validation error", issues: err.issues });
    }
    const fastifyErr = err as { statusCode?: number; message?: string; code?: string };
    if (typeof fastifyErr.statusCode === "number" && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply.status(fastifyErr.statusCode).send({
        error: fastifyErr.message || "Bad request",
        code: fastifyErr.code || "BAD_REQUEST",
      });
    }
    logger.error({ err }, "Unhandled HTTP error");
    return reply.status(500).send({ error: "Internal server error" });
  });

  // Operations Dashboard UI (served at /)
  app.get("/", async (_req, reply) => {
    return reply.type("text/html; charset=utf-8").send(DASHBOARD_HTML);
  });

  // Health & readiness
  app.get("/health", async () => {
    await db.execute(sql`select 1`);
    return { status: "ok", timestamp: new Date().toISOString() };
  });

  // =========================================================================
  // Multi-Account & API Key Management
  // =========================================================================

  // List accounts (admin sees all; tenant key sees only its own account)
  app.get("/api/v1/accounts", { preHandler: requireApiKey }, async (req) => {
    const auth = getAuthContext(req);
    const accounts = auth.role === "admin" ? await listAllAccounts() : await listAccessibleAccounts(auth);
    return { role: auth.role, count: accounts.length, accounts };
  });

  // Create a telephony account (Smartflo or MyOperator, admin only)
  app.post("/api/v1/accounts", { preHandler: requireAdmin }, async (req, reply) => {
    const body = z
      .object({
        name: z.string().min(2).max(120),
        slug: z.string().min(3).max(64).optional(),
        timezone: z.string().default("Asia/Kolkata"),
        provider: z.enum(["smartflo", "myoperator"]).default("smartflo"),
        smartfloBaseUrl: z.string().url().optional(),
        smartfloApiKey: z.string().min(1).optional(),
        smartfloEmail: z.string().email().optional(),
        smartfloPassword: z.string().min(1).optional(),
        smartfloWebhookSecret: z.string().min(1).optional(),
        myoperatorBaseUrl: z.string().url().optional(),
        myoperatorApiToken: z.string().min(1).optional(),
        myoperatorCompanyId: z.string().min(1).optional(),
        myoperatorWebhookSecret: z.string().min(1).optional(),
      })
      .parse(req.body);
    const created = await createAccount(body);
    return reply.status(201).send(created);
  });

  // Get an account's decrypted credentials for admin edit form (admin only)
  app.get("/api/v1/accounts/:account/credentials", { preHandler: requireAdmin }, async (req) => {
    const { account } = z.object({ account: z.string().min(1) }).parse(req.params);
    return getAccountCredentialsForEdit(account);
  });

  // Update a telephony account's settings or credentials (admin only)
  app.patch("/api/v1/accounts/:account", { preHandler: requireAdmin }, async (req) => {
    const { account } = z.object({ account: z.string().min(1) }).parse(req.params);
    const body = z
      .object({
        name: z.string().min(2).max(120).optional(),
        slug: z.string().min(3).max(64).optional(),
        timezone: z.string().optional(),
        active: z.boolean().optional(),
        provider: z.enum(["smartflo", "myoperator"]).optional(),
        smartfloBaseUrl: z.string().url().nullable().optional(),
        smartfloApiKey: z.string().nullable().optional(),
        smartfloEmail: z.string().email().nullable().optional(),
        smartfloPassword: z.string().nullable().optional(),
        smartfloWebhookSecret: z.string().nullable().optional(),
        myoperatorBaseUrl: z.string().url().nullable().optional(),
        myoperatorApiToken: z.string().nullable().optional(),
        myoperatorCompanyId: z.string().nullable().optional(),
        myoperatorWebhookSecret: z.string().nullable().optional(),
      })
      .parse(req.body);
    return updateAccount(account, body);
  });

  // Test telephony API connection (Smartflo or MyOperator) for an account (admin only)
  app.post("/api/v1/accounts/:account/test-connection", { preHandler: requireAdmin }, async (req) => {
    const { account } = z.object({ account: z.string().min(1) }).parse(req.params);
    const tenant = await getTenantByIdentifier(account);
    if (!tenant) {
      throw new NotFoundError(`Account "${account}" not found.`);
    }
    const { client } = await getTelephonyClientForTenant(tenant.id);
    const fetchedAgents = await client.getAgents();
    return {
      ok: true,
      account: tenant.slug ?? tenant.name,
      provider: client.provider,
      agentsFound: fetchedAgents.length,
    };
  });

  // List API keys (admin only; optionally filter by ?account=<slug>)
  app.get("/api/v1/api-keys", { preHandler: requireAdmin }, async (req) => {
    const q = z.object({ account: z.string().optional() }).parse(req.query);
    let tenantId: string | undefined;
    if (q.account) {
      const tenant = await getTenantByIdentifier(q.account);
      if (!tenant) throw new NotFoundError(`Account "${q.account}" not found.`);
      tenantId = tenant.id;
    }
    const keys = await listApiKeyRecords(tenantId);
    return { count: keys.length, keys };
  });

  // Issue a client-scoped API key bound to a single Smartflo account (admin only)
  app.post("/api/v1/accounts/:account/api-keys", { preHandler: requireAdmin }, async (req, reply) => {
    const { account } = z.object({ account: z.string().min(1) }).parse(req.params);
    const body = z.object({ name: z.string().min(2).max(120) }).parse(req.body);
    const created = await createApiKeyRecord({
      name: body.name,
      role: "tenant",
      accountIdentifier: account,
    });
    return reply.status(201).send({
      ...created,
      note: "Save this apiKey now; it will not be shown again.",
    });
  });

  // Issue an admin API key that can access all Smartflo accounts (admin only)
  app.post("/api/v1/admin/api-keys", { preHandler: requireAdmin }, async (req, reply) => {
    const body = z.object({ name: z.string().min(2).max(120) }).parse(req.body);
    const created = await createApiKeyRecord({
      name: body.name,
      role: "admin",
    });
    return reply.status(201).send({
      ...created,
      note: "Save this apiKey now; it will not be shown again.",
    });
  });

  // Reveal an existing active API key (admin only)
  app.get("/api/v1/api-keys/:id/reveal", { preHandler: requireAdmin }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return revealApiKeyRecord(id);
  });

  // Delete an API key (admin only)
  app.delete("/api/v1/api-keys/:id", { preHandler: requireAdmin }, async (req) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return revokeApiKeyRecord(id);
  });

  // =========================================================================
  // Sync & Analytics Endpoints (Tenant-Scoped)
  // =========================================================================

  // Sync status
  app.get("/api/v1/sync/status", { preHandler: requireApiKey }, async (req) => {
    const tenant = await resolveTenantForContext(getAuthContext(req), extractRequestedAccount(req));
    const recent = await db
      .select()
      .from(syncLogs)
      .where(eq(syncLogs.tenantId, tenant.id))
      .orderBy(desc(syncLogs.startedAt))
      .limit(10);
    return { tenantId: tenant.id, accountSlug: tenant.slug, recentSyncs: recent };
  });

  // Trigger bounded sync for an account
  app.post("/api/v1/sync/calls", { preHandler: requireApiKey }, async (req) => {
    const body = z
      .object({
        account: z.string().max(120).optional(),
        from: z.string().datetime({ offset: true }),
        to: z.string().datetime({ offset: true }),
        syncType: z.enum(["manual", "backfill"]).default("manual"),
        syncAgentsFirst: z.boolean().default(true),
      })
      .parse(req.body);
    const tenant = await resolveTenantForContext(
      getAuthContext(req),
      body.account ?? extractRequestedAccount(req)
    );
    const range = validateDateRange(body.from, body.to, 31);
    return syncCallsWindow({
      tenantId: tenant.id,
      from: range.from,
      to: range.to,
      syncType: body.syncType,
      syncAgentsFirst: body.syncAgentsFirst,
    });
  });

  // Daily report (supports ?insights=true for full report with AI insights)
  app.get("/api/v1/reports/daily", { preHandler: requireApiKey }, async (req) => {
    const tenant = await resolveTenantForContext(getAuthContext(req), extractRequestedAccount(req));
    const q = z
      .object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        timezone: z.string().optional(),
        insights: z.enum(["true", "false"]).optional(),
      })
      .parse(req.query);
    const date = q.date ?? getTodayYmd(tenant.timezone);
    const timezone = q.timezone ?? tenant.timezone;
    if (q.insights === "true") {
      return generateFullDailyReport({ tenantId: tenant.id, date, timezone, includeAiInsights: true });
    }
    return getDailyCallReport({ tenantId: tenant.id, date, timezone });
  });

  // Agent report
  app.get("/api/v1/reports/agents", { preHandler: requireApiKey }, async (req) => {
    const tenant = await resolveTenantForContext(getAuthContext(req), extractRequestedAccount(req));
    const q = z
      .object({
        from: z.string().datetime({ offset: true }),
        to: z.string().datetime({ offset: true }),
        agentId: z.string().uuid().optional(),
      })
      .parse(req.query);
    const range = validateDateRange(q.from, q.to);
    return getAgentPerformance({
      tenantId: tenant.id,
      from: range.from,
      to: range.to,
      agentId: q.agentId,
    });
  });

  // Conversion funnel
  app.get("/api/v1/reports/conversions", { preHandler: requireApiKey }, async (req) => {
    const tenant = await resolveTenantForContext(getAuthContext(req), extractRequestedAccount(req));
    const q = z
      .object({
        from: z.string().datetime({ offset: true }),
        to: z.string().datetime({ offset: true }),
      })
      .parse(req.query);
    const range = validateDateRange(q.from, q.to);
    return getConversionFunnel({ tenantId: tenant.id, from: range.from, to: range.to });
  });

  // Distinct branches/departments for filter dropdown
  app.get("/api/v1/departments", { preHandler: requireApiKey }, async (req) => {
    const tenant = await resolveTenantForContext(getAuthContext(req), extractRequestedAccount(req));
    const q = z
      .object({
        from: z.string().datetime({ offset: true }),
        to: z.string().datetime({ offset: true }),
      })
      .parse(req.query);
    const range = validateDateRange(q.from, q.to);
    return getDepartments({ tenantId: tenant.id, from: range.from, to: range.to });
  });

  // Search calls
  app.get("/api/v1/calls", { preHandler: requireApiKey }, async (req) => {
    const tenant = await resolveTenantForContext(getAuthContext(req), extractRequestedAccount(req));
    const q = z
      .object({
        from: z.string().datetime({ offset: true }),
        to: z.string().datetime({ offset: true }),
        agentId: z.string().uuid().optional(),
        department: z.string().max(120).optional(),
        status: z.string().optional(),
        outcome: z.string().optional(),
        hasFollowup: z.enum(["true", "false"]).optional(),
        searchText: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
      })
      .parse(req.query);
    const range = validateDateRange(q.from, q.to);
    return searchCalls({
      tenantId: tenant.id,
      from: range.from,
      to: range.to,
      agentId: q.agentId,
      department: q.department,
      status: q.status,
      outcome: q.outcome,
      hasFollowup: q.hasFollowup === "true",
      searchText: q.searchText,
      limit: q.limit,
    });
  });

  // Call detail
  app.get("/api/v1/calls/:id", { preHandler: requireApiKey }, async (req) => {
    const tenant = await resolveTenantForContext(getAuthContext(req), extractRequestedAccount(req));
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return getCallDetails(tenant.id, id);
  });

  // Protected transcript (audit logged)
  app.get("/api/v1/calls/:id/transcript", { preHandler: requireApiKey }, async (req) => {
    const start = Date.now();
    const auth = getAuthContext(req);
    const tenant = await resolveTenantForContext(auth, extractRequestedAccount(req));
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const transcript = await getCallTranscript(tenant.id, id);
    await recordToolAudit({
      tenantId: tenant.id,
      actor: auth.actor,
      toolName: "GET /api/v1/calls/:id/transcript",
      parameters: { callId: id },
      outcome: "success",
      durationMs: Date.now() - start,
    });
    return transcript;
  });

  // Trigger transcription + analysis for a call (verified against caller's tenant)
  app.post("/api/v1/calls/:id/analyze", { preHandler: requireApiKey }, async (req) => {
    const tenant = await resolveTenantForContext(getAuthContext(req), extractRequestedAccount(req));
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const owned = await db
      .select({ id: calls.id })
      .from(calls)
      .where(and(eq(calls.id, id), eq(calls.tenantId, tenant.id)))
      .limit(1);
    if (!owned[0]) {
      throw new NotFoundError(`Call "${id}" not found in account "${tenant.slug ?? tenant.name}".`);
    }
    await transcribeCallRecording(id);
    const analysis = await analyzeCallTranscript(id);
    return { status: "completed", analysisId: analysis.id };
  });

  // Natural-language analytics Q&A bot endpoint (audit logged)
  app.post("/api/v1/ask", { preHandler: requireApiKey }, async (req) => {
    const start = Date.now();
    const auth = getAuthContext(req);
    const body = z
      .object({
        account: z.string().max(120).optional(),
        question: z.string().min(3).max(500),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        from: z.string().datetime({ offset: true }).optional(),
        to: z.string().datetime({ offset: true }).optional(),
        timezone: z.string().optional(),
      })
      .parse(req.body);
    const tenant = await resolveTenantForContext(auth, body.account ?? extractRequestedAccount(req));

    const range = body.from && body.to ? validateDateRange(body.from, body.to) : undefined;
    const result = await askCallAnalytics({
      tenantId: tenant.id,
      question: body.question,
      date: body.date ?? getTodayYmd(tenant.timezone),
      from: range?.from,
      to: range?.to,
      timezone: body.timezone ?? tenant.timezone,
    });

    await recordToolAudit({
      tenantId: tenant.id,
      actor: auth.actor,
      toolName: "POST /api/v1/ask",
      parameters: { question: body.question, date: body.date, account: tenant.slug },
      outcome: "success",
      durationMs: Date.now() - start,
    });

    return result;
  });

  // Safe provider metadata (never exposes secrets)
  app.get("/api/v1/providers", { preHandler: requireApiKey }, async () => {
    return getSafeProviderMetadata();
  });

  // Daily transcription & analysis quota status (rolling 24h / 1h)
  app.get("/api/v1/quota/status", { preHandler: requireApiKey }, async () => {
    return getDailyQuotaStatus();
  });

  // Historical transcription backfill progress & ETA per organization
  app.get("/api/v1/backfill/status", { preHandler: requireApiKey }, async () => {
    return getBackfillProgressStatus();
  });

  // Queue depths & health (observability; degrades gracefully in serverless without Redis)
  app.get("/api/v1/queues/status", { preHandler: requireApiKey }, async () => {
    if (process.env.VERCEL && !process.env.REDIS_URL) {
      return {
        mode: "serverless",
        queues: {
          sync: { waiting: 0, active: 0, completed: 0, failed: 0 },
          recording: { waiting: 0, active: 0, completed: 0, failed: 0 },
          transcription: { waiting: 0, active: 0, completed: 0, failed: 0 },
          analysis: { waiting: 0, active: 0, completed: 0, failed: 0 },
        },
      };
    }
    const { syncQueue, recordingQueue, transcriptionQueue, analysisQueue } = createQueues();
    const [sync, recording, transcription, analysis] = await Promise.all([
      syncQueue.getJobCounts(),
      recordingQueue.getJobCounts(),
      transcriptionQueue.getJobCounts(),
      analysisQueue.getJobCounts(),
    ]);
    return { mode: "bullmq", queues: { sync, recording, transcription, analysis } };
  });

  // Enqueue pending answered calls (or process inline batch on Vercel serverless when Redis is absent)
  app.post("/api/v1/queues/enqueue-pending", { preHandler: requireApiKey }, async (req) => {
    const body = z
      .object({
        account: z.string().max(120).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      })
      .parse(req.body ?? {});
    const tenant = await resolveTenantForContext(
      getAuthContext(req),
      body.account ?? extractRequestedAccount(req)
    );

    const allPending = await db
      .select({ recordingId: recordings.id, callId: calls.id })
      .from(calls)
      .innerJoin(recordings, eq(recordings.callId, calls.id))
      .leftJoin(callAnalyses, eq(callAnalyses.callId, calls.id))
      .where(
        and(
          eq(calls.tenantId, tenant.id),
          eq(calls.status, "answered"),
          sql`${recordings.status} != 'failed'`,
          isNull(callAnalyses.id)
        )
      )
      .orderBy(desc(calls.startedAt))
      .limit(200);

    const batchSize =
      process.env.VERCEL && !process.env.REDIS_URL ? Math.min(body.limit, 5) : Math.min(body.limit, 50);
    const batch = allPending.slice(0, batchSize);

    if (process.env.VERCEL && !process.env.REDIS_URL) {
      let processed = 0;
      let failed = 0;
      for (const item of batch) {
        try {
          await transcribeCallRecording(item.callId);
          await analyzeCallTranscript(item.callId);
          processed += 1;
        } catch (err) {
          failed += 1;
          logger.warn({ callId: item.callId, err }, "Inline serverless call processing failed");
        }
      }
      const remaining = Math.max(0, allPending.length - batch.length);
      return { enqueued: processed, processed, failed, remaining, mode: "inline" };
    }

    const { recordingQueue } = createQueues();
    for (const item of batch) {
      await recordingQueue.add(
        "process-recording",
        { recordingId: item.recordingId, callId: item.callId },
        { jobId: `rec-${item.recordingId}` }
      );
    }

    return {
      enqueued: batch.length,
      processed: 0,
      failed: 0,
      remaining: Math.max(0, allPending.length - batch.length),
      mode: "queue",
    };
  });

  // Scheduled multi-account sync + inline transcription/analysis (designed for external cron e.g. cron-job.org)
  app.post("/api/v1/cron/sync", { preHandler: requireCronAuth }, async (req) => {
    const startedAt = Date.now();
    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    const rawBody =
      req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const params = z
      .object({
        account: z.string().max(120).optional(),
        windowMinutes: z.coerce.number().int().min(5).max(1440).default(60),
        processLimit: z.coerce.number().int().min(0).max(100).default(40),
        timeBudgetMs: z.coerce.number().int().min(5000).max(240000).optional(),
        reserveAnalysisTokens: z.coerce
          .number()
          .int()
          .min(0)
          .max(50000000)
          .default(env.BACKFILL_LIVE_RESERVE_ANALYSIS_TOKENS),
        liveWindowHours: z.coerce
          .number()
          .int()
          .min(1)
          .max(168)
          .default(env.LIVE_CALL_ANALYSIS_WINDOW_HOURS),
        transcribeOnly: z
          .union([z.boolean(), z.enum(["true", "false"])])
          .transform((v) => v === true || v === "true")
          .default(false),
        sync: z
          .union([z.boolean(), z.enum(["true", "false"])])
          .transform((v) => v === true || v === "true")
          .default(false),
      })
      .parse({ ...rawQuery, ...rawBody });

    const runInBackground = Boolean(process.env.VERCEL) && !params.sync;
    const effectiveTimeBudgetMs = params.timeBudgetMs ?? (runInBackground ? 180000 : 15000);
    const cleanupAudio = Boolean(process.env.VERCEL) || env.CLEANUP_AUDIO_AFTER_TRANSCRIPTION;

    const executeCronSync = async () => {
      const toDate = new Date();
      const fromDate = new Date(toDate.getTime() - params.windowMinutes * 60 * 1000);

      const tenantsToSync = params.account
        ? await getTenantByIdentifier(params.account).then((t) => {
            if (!t || !t.active) {
              throw new NotFoundError(`Smartflo account "${params.account}" not found or inactive.`);
            }
            return [t];
          })
        : await listSyncableTenants();

      const syncResults: Array<Record<string, unknown>> = [];

      for (const tenant of tenantsToSync) {
        try {
          const summary = await syncCallsWindow({
            tenantId: tenant.id,
            from: fromDate,
            to: toDate,
            syncType: "cron",
          });
          syncResults.push({
            account: tenant.slug ?? tenant.name,
            status: summary.status,
            callsFetched: summary.callsFetched,
            newCalls: summary.newCalls,
            updatedCalls: summary.updatedCalls,
            recordingUrlsFound: summary.recordingUrlsFound,
          });
        } catch (err) {
          logger.error({ tenantId: tenant.id, err }, "Cron sync failed for tenant");
          syncResults.push({
            account: tenant.slug ?? tenant.name,
            status: "failed",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      let attempted = 0;
      let processed = 0;
      let transcribed = 0;
      let analyzed = 0;
      let failed = 0;
      let skippedAnalysisReserve = 0;
      let remaining = 0;
      let stoppedByTimeBudget = false;
      let stoppedByQuota = false;
      let transcriptionRateLimited = false;
      let analysisRateLimited = false;

      if (params.processLimit > 0 && tenantsToSync.length > 0) {
        const quota = await getDailyQuotaStatus();
        const quotaBlocked = params.transcribeOnly
          ? !quota.canTranscribe
          : !quota.canTranscribe && !quota.canAnalyze;

        if (quotaBlocked) {
          stoppedByQuota = true;
          logger.info({ reason: quota.blockedReason }, "Skipping cron inline processing: daily/hourly quota reached");
        } else {
          const tenantIds = tenantsToSync.map((t) => t.id);
          const liveCutoffMs = Date.now() - params.liveWindowHours * 60 * 60 * 1000;
          let remainingTranscriptions = quota.transcriptions.remaining;
          let remainingAnalyses = quota.analyses.remaining;
          let remainingAnalysisTokens = quota.analysisTokens.remaining;
          const estTokensPerAnalysis = quota.analysisTokens.estimatedPerAnalysis;

          // Pass 1 (highest priority): Always transcribe the latest untranscribed calls first
          // so already-transcribed/unanalyzed calls can never starve live transcription.
          let pendingUntranscribedCount = 0;
          if (quota.canTranscribe && remainingTranscriptions > 0) {
            const pendingUntranscribed = await db
              .select({
                callId: calls.id,
                tenantId: calls.tenantId,
                startedAt: calls.startedAt,
              })
              .from(calls)
              .innerJoin(recordings, eq(recordings.callId, calls.id))
              .where(
                and(
                  inArray(calls.tenantId, tenantIds),
                  eq(calls.status, "answered"),
                  sql`${recordings.status} != 'failed'`,
                  sql`${recordings.status} != 'missing'`,
                  sql`not exists (select 1 from transcripts t where t.call_id = ${calls.id} and t.status = 'completed')`
                )
              )
              .orderBy(desc(calls.startedAt))
              .limit(100);

            pendingUntranscribedCount = pendingUntranscribed.length;
            const trBatch = pendingUntranscribed.slice(
              0,
              Math.min(params.processLimit, remainingTranscriptions)
            );

            for (const item of trBatch) {
              if (Date.now() - startedAt >= effectiveTimeBudgetMs) {
                stoppedByTimeBudget = true;
                break;
              }
              if (transcriptionRateLimited) {
                break;
              }
              const isLiveCall = item.startedAt.getTime() >= liveCutoffMs;
              const allowAnalysis =
                !params.transcribeOnly &&
                !analysisRateLimited &&
                remainingAnalyses > 0 &&
                canAnalyzeWithTokenReserve({
                  remainingAnalysisTokens,
                  estimatedTokensPerAnalysis: estTokensPerAnalysis,
                  liveReserveTokens: params.reserveAnalysisTokens,
                  isLiveCall,
                });

              attempted += 1;
              try {
                try {
                  await transcribeCallRecording(item.callId, { cleanupAudio });
                  transcribed += 1;
                  remainingTranscriptions -= 1;
                } catch (err) {
                  const classified = classifyRateLimitError(err);
                  if (classified.kind === "daily_limit" || classified.kind === "hourly_limit") {
                    transcriptionRateLimited = true;
                    stoppedByQuota = true;
                    logger.warn(
                      { callId: item.callId, kind: classified.kind, err },
                      "Stopping cron inline transcription due to provider quota limit"
                    );
                    break;
                  }
                  throw err;
                }

                if (allowAnalysis) {
                  try {
                    await analyzeCallTranscript(item.callId);
                    analyzed += 1;
                    remainingAnalyses -= 1;
                    remainingAnalysisTokens = Math.max(
                      0,
                      remainingAnalysisTokens - estTokensPerAnalysis
                    );
                  } catch (err) {
                    const classified = classifyRateLimitError(err);
                    if (classified.kind === "daily_limit" || classified.kind === "hourly_limit") {
                      analysisRateLimited = true;
                      stoppedByQuota = true;
                      logger.warn(
                        { callId: item.callId, kind: classified.kind, err },
                        "Stopping cron inline analysis due to provider quota limit; continuing transcriptions"
                      );
                    } else {
                      throw err;
                    }
                  }
                } else if (!params.transcribeOnly && !isLiveCall && !analysisRateLimited) {
                  skippedAnalysisReserve += 1;
                }
                processed += 1;
              } catch (err) {
                failed += 1;
                logger.warn({ callId: item.callId, err }, "Cron inline call processing failed");
              }
            }
          }

          // Pass 2: Analyze already-transcribed calls (newest first), respecting live-call token reserve.
          if (
            !params.transcribeOnly &&
            !stoppedByTimeBudget &&
            !analysisRateLimited &&
            remainingAnalyses > 0 &&
            remainingAnalysisTokens >= estTokensPerAnalysis
          ) {
            const analysisSlotsLeft = Math.max(0, params.processLimit - analyzed);
            if (analysisSlotsLeft > 0) {
              const pendingAnalysis = await db
                .select({
                  callId: calls.id,
                  tenantId: calls.tenantId,
                  startedAt: calls.startedAt,
                })
                .from(calls)
                .leftJoin(callAnalyses, eq(callAnalyses.callId, calls.id))
                .where(
                  and(
                    inArray(calls.tenantId, tenantIds),
                    eq(calls.status, "answered"),
                    isNull(callAnalyses.id),
                    sql`exists (select 1 from transcripts t where t.call_id = ${calls.id} and t.status = 'completed')`
                  )
                )
                .orderBy(desc(calls.startedAt))
                .limit(analysisSlotsLeft);

              for (const item of pendingAnalysis) {
                if (Date.now() - startedAt >= effectiveTimeBudgetMs) {
                  stoppedByTimeBudget = true;
                  break;
                }
                if (analysisRateLimited || remainingAnalyses <= 0) {
                  break;
                }
                const isLiveCall = item.startedAt.getTime() >= liveCutoffMs;
                const allowAnalysis = canAnalyzeWithTokenReserve({
                  remainingAnalysisTokens,
                  estimatedTokensPerAnalysis: estTokensPerAnalysis,
                  liveReserveTokens: params.reserveAnalysisTokens,
                  isLiveCall,
                });
                if (!allowAnalysis) {
                  if (!isLiveCall) skippedAnalysisReserve += 1;
                  // Ordered newest -> oldest: once we hit old calls below reserve, all remaining are older too.
                  if (!isLiveCall) break;
                  continue;
                }

                attempted += 1;
                try {
                  await analyzeCallTranscript(item.callId);
                  analyzed += 1;
                  processed += 1;
                  remainingAnalyses -= 1;
                  remainingAnalysisTokens = Math.max(
                    0,
                    remainingAnalysisTokens - estTokensPerAnalysis
                  );
                } catch (err) {
                  const classified = classifyRateLimitError(err);
                  if (classified.kind === "daily_limit" || classified.kind === "hourly_limit") {
                    analysisRateLimited = true;
                    stoppedByQuota = true;
                    logger.warn(
                      { callId: item.callId, kind: classified.kind, err },
                      "Stopping cron inline analysis due to provider quota limit"
                    );
                    break;
                  }
                  failed += 1;
                  logger.warn({ callId: item.callId, err }, "Cron inline call analysis failed");
                }
              }
            }
          }

          remaining = Math.max(0, pendingUntranscribedCount - transcribed);
        }
      }

      const result = {
        status: "ok",
        mode: runInBackground ? "background" : "sync",
        transcribeOnly: params.transcribeOnly,
        durationMs: Date.now() - startedAt,
        windowMinutes: params.windowMinutes,
        tenantsSynced: tenantsToSync.length,
        syncResults,
        processing: {
          attempted,
          processed,
          transcribed,
          analyzed,
          failed,
          skippedAnalysisReserve,
          analysisRateLimited,
          remaining,
          stoppedByTimeBudget,
          stoppedByQuota,
        },
      };

      logger.info(result, "Cron sync finished");
      return result;
    };

    if (runInBackground) {
      waitUntil(
        executeCronSync().catch((err) => {
          logger.error({ err }, "Background cron sync failed");
        })
      );
      return {
        status: "accepted",
        mode: "background",
        transcribeOnly: params.transcribeOnly,
        windowMinutes: params.windowMinutes,
        processLimit: params.processLimit,
        startedAt: new Date(startedAt).toISOString(),
      };
    }

    return executeCronSync();
  });

  // Scheduled historical transcription backfill chunk (designed for cron-job.org on Vercel Fluid Compute).
  // Processes latest -> oldest fairly across all active organizations while reserving daily quota for live calls.
  app.post("/api/v1/cron/transcribe-backfill", { preHandler: requireCronAuth }, async (req) => {
    const startedAt = Date.now();
    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    const rawBody =
      req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const params = z
      .object({
        account: z.string().max(120).optional(),
        batchSize: z.coerce.number().int().min(1).max(200).default(60),
        maxAudioSeconds: z.coerce
          .number()
          .int()
          .min(60)
          .max(15000)
          .default(env.BACKFILL_CHUNK_MAX_AUDIO_SECONDS),
        reserveAudioSeconds: z.coerce
          .number()
          .int()
          .min(0)
          .max(100000)
          .default(env.BACKFILL_LIVE_RESERVE_AUDIO_SECONDS),
        reserveRequests: z.coerce
          .number()
          .int()
          .min(0)
          .max(10000)
          .default(env.BACKFILL_LIVE_RESERVE_REQUESTS),
        reserveAnalysisTokens: z.coerce
          .number()
          .int()
          .min(0)
          .max(50000000)
          .default(env.BACKFILL_LIVE_RESERVE_ANALYSIS_TOKENS),
        concurrency: z.coerce.number().int().min(1).max(6).default(env.TRANSCRIPTION_WORKER_CONCURRENCY),
        timeBudgetMs: z.coerce.number().int().min(10000).max(250000).optional(),
        excludeRecentMinutes: z.coerce.number().int().min(0).max(1440).default(15),
        order: z.enum(["newest", "oldest"]).default("newest"),
        transcribeOnly: z
          .union([z.boolean(), z.enum(["true", "false"])])
          .transform((v) => v === true || v === "true")
          .default(true),
        cleanupAudio: z
          .union([z.boolean(), z.enum(["true", "false"])])
          .transform((v) => v === true || v === "true")
          .default(true),
        fairPerAccount: z
          .union([z.boolean(), z.enum(["true", "false"])])
          .transform((v) => v === true || v === "true")
          .default(true),
        sync: z
          .union([z.boolean(), z.enum(["true", "false"])])
          .transform((v) => v === true || v === "true")
          .default(false),
      })
      .parse({ ...rawQuery, ...rawBody });

    const runInBackground = Boolean(process.env.VERCEL) && !params.sync;
    const effectiveTimeBudgetMs = params.timeBudgetMs ?? (runInBackground ? 210000 : 60000);

    const executeBackfillChunk = async () => {
      const result = await runDailyBatchWorkerPool({
        account: params.account,
        batchSize: params.batchSize,
        transcribeConcurrency: params.concurrency,
        downloadConcurrency: params.concurrency,
        analyzeConcurrency: params.concurrency,
        transcribeOnly: params.transcribeOnly,
        cleanupAudio: params.cleanupAudio,
        order: params.order,
        fairPerAccount: params.fairPerAccount,
        reserveAudioSeconds: params.reserveAudioSeconds,
        reserveRequests: params.reserveRequests,
        reserveAnalysisTokens: params.reserveAnalysisTokens,
        maxAudioSeconds: params.maxAudioSeconds,
        timeBudgetMs: effectiveTimeBudgetMs,
        excludeRecentMinutes: params.excludeRecentMinutes,
      });

      const response = {
        status: "ok",
        mode: runInBackground ? "background" : "sync",
        order: params.order,
        transcribeOnly: params.transcribeOnly,
        stoppedReason: result.stoppedReason,
        processed: result.processed,
        transcribed: result.transcribed,
        analyzed: result.analyzed,
        failed: result.failed,
        skippedQuota: result.skippedQuota,
        audioSecondsProcessed: result.audioSecondsProcessed,
        remainingPending: result.remainingPending,
        perAccount: result.perAccount,
        durationMs: result.durationMs,
        quotaAfter: result.quotaAfter,
      };

      logger.info(response, "Cron transcription backfill chunk finished");
      return response;
    };

    if (runInBackground) {
      waitUntil(
        executeBackfillChunk().catch((err) => {
          logger.error({ err }, "Background cron transcription backfill failed");
        })
      );
      return {
        status: "accepted",
        mode: "background",
        order: params.order,
        transcribeOnly: params.transcribeOnly,
        batchSize: params.batchSize,
        maxAudioSeconds: params.maxAudioSeconds,
        reserveAudioSeconds: params.reserveAudioSeconds,
        timeBudgetMs: effectiveTimeBudgetMs,
        startedAt: new Date(startedAt).toISOString(),
      };
    }

    return executeBackfillChunk();
  });

  // Smartflo webhook receiver (default account, backward compatible)
  app.post("/api/v1/webhooks/smartflow", async (req, reply) => {
    if (env.SMARTFLOW_WEBHOOK_SECRET) {
      const provided = String(req.headers["x-webhook-secret"] ?? "");
      if (provided !== env.SMARTFLOW_WEBHOOK_SECRET) {
        throw new UnauthorizedError("Invalid webhook secret.");
      }
    }
    const tenant = await getOrCreateDefaultTenant();
    const { call } = parseSmartfloWebhook(req.body, tenant.timezone);
    const result = await upsertNormalizedCall(tenant.id, call);
    logger.info(
      { tenantId: tenant.id, callId: result.callId, externalId: call.externalId, isNew: result.isNew },
      "Smartflo webhook ingested"
    );
    return reply.status(200).send({ received: true, callId: result.callId });
  });

  // Smartflo webhook receiver for a specific account slug or UUID
  app.post("/api/v1/webhooks/smartflow/:account", async (req, reply) => {
    const { account } = z.object({ account: z.string().min(1) }).parse(req.params);
    const tenant = await getTenantByIdentifier(account);
    if (!tenant || !tenant.active) {
      throw new NotFoundError(`Smartflo account "${account}" not found or inactive.`);
    }
    const expectedSecret = getWebhookSecretForTenant(tenant);
    if (expectedSecret) {
      const provided = String(req.headers["x-webhook-secret"] ?? "");
      if (provided !== expectedSecret) {
        throw new UnauthorizedError("Invalid webhook secret.");
      }
    }
    const { call } = parseSmartfloWebhook(req.body, tenant.timezone);
    const result = await upsertNormalizedCall(tenant.id, call);
    logger.info(
      { tenantId: tenant.id, accountSlug: tenant.slug, callId: result.callId, externalId: call.externalId, isNew: result.isNew },
      "Smartflo account webhook ingested"
    );
    return reply.status(200).send({ received: true, accountSlug: tenant.slug, callId: result.callId });
  });

  const handleMyOperatorWebhook = async (
    tenantId: string,
    accountSlug: string | null,
    expectedSecret: string,
    req: FastifyRequest,
    reply: FastifyReply
  ) => {
    if (expectedSecret) {
      const q = (req.query ?? {}) as Record<string, unknown>;
      const provided = String(req.headers["x-webhook-secret"] ?? q.secret ?? "");
      if (!safeSecretEquals(provided, expectedSecret)) {
        throw new UnauthorizedError("Invalid webhook secret.");
      }
    }

    const parsed = parseMyOperatorWebhook(req.body);

    if (parsed.kind === "ignored") {
      return reply.status(200).send({
        received: true,
        ignored: true,
        eventType: parsed.eventType,
        accountSlug,
      });
    }

    if (parsed.kind === "disposition") {
      await db
        .update(calls)
        .set({ disposition: parsed.disposition, updatedAt: new Date() })
        .where(and(eq(calls.tenantId, tenantId), eq(calls.externalId, parsed.externalId)));
      logger.info(
        { tenantId, accountSlug, externalId: parsed.externalId, eventType: parsed.eventType },
        "MyOperator disposition webhook ingested"
      );
      return reply.status(200).send({
        received: true,
        updatedDisposition: true,
        externalId: parsed.externalId,
        accountSlug,
      });
    }

    const result = await upsertNormalizedCall(tenantId, parsed.call);
    logger.info(
      {
        tenantId,
        accountSlug,
        callId: result.callId,
        externalId: parsed.call.externalId,
        eventType: parsed.eventType,
        isNew: result.isNew,
      },
      "MyOperator webhook ingested"
    );
    return reply.status(200).send({
      received: true,
      accountSlug,
      callId: result.callId,
      eventType: parsed.eventType,
    });
  };

  // MyOperator webhook receiver (default account)
  app.post("/api/v1/webhooks/myoperator", async (req, reply) => {
    const tenant = await getOrCreateDefaultTenant();
    return handleMyOperatorWebhook(tenant.id, tenant.slug, env.MYOPERATOR_WEBHOOK_SECRET, req, reply);
  });

  // MyOperator webhook receiver for a specific account slug or UUID
  app.post("/api/v1/webhooks/myoperator/:account", async (req, reply) => {
    const { account } = z.object({ account: z.string().min(1) }).parse(req.params);
    const tenant = await getTenantByIdentifier(account);
    if (!tenant || !tenant.active) {
      throw new NotFoundError(`MyOperator account "${account}" not found or inactive.`);
    }
    const expectedSecret = getWebhookSecretForTenant(tenant);
    return handleMyOperatorWebhook(tenant.id, tenant.slug, expectedSecret, req, reply);
  });

  // Authenticated Streamable HTTP MCP endpoint (stateless per-request, multi-account aware)
  app.post("/mcp", { preHandler: requireApiKey }, async (req, reply) => {
    const auth = getAuthContext(req);
    const mcpServer = createMcpServer(auth);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    reply.hijack();
    await mcpServer.connect(transport);
    try {
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } finally {
      await transport.close();
      await mcpServer.close();
    }
  });

  return app;
}
