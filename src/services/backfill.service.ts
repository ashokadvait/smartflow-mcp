import { and, asc, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { env } from "../config/env.js";
import { db } from "../db/client.js";
import { callAnalyses, calls, recordings, tenants, transcripts } from "../db/schema/index.js";
import { analyzeCallTranscript } from "../pipeline/analysis.pipeline.js";
import { downloadAndValidateRecording } from "../pipeline/recording.pipeline.js";
import { transcribeCallRecording } from "../pipeline/transcription.pipeline.js";
import { PermanentJobError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { getTenantByIdentifier, listSyncableTenants } from "./account.service.js";
import {
  classifyRateLimitError,
  getDailyQuotaStatus,
  getDefaultQuotaLimits,
  RpmRateLimiter,
  type DailyQuotaStatus,
  type QuotaLimits,
} from "./quota.service.js";
import { syncCallsWindow } from "./sync.service.js";

export interface BackfillCallsOptions {
  account?: string;
  allAccounts?: boolean;
  from: Date;
  to: Date;
  chunkDays?: number;
  order?: "newest" | "oldest";
  onChunkComplete?: (info: {
    account: string;
    chunkIndex: number;
    totalChunks: number;
    from: Date;
    to: Date;
    callsFetched: number;
    newCalls: number;
    updatedCalls: number;
    recordingUrlsFound: number;
    error?: string;
  }) => void;
}

export interface BackfillCallsResult {
  accountsProcessed: number;
  chunksTotal: number;
  chunksSucceeded: number;
  chunksFailed: number;
  callsFetched: number;
  newCalls: number;
  updatedCalls: number;
  recordingUrlsFound: number;
  missingAudio: number;
  accountSummaries: Array<{
    account: string;
    tenantId: string;
    chunksSucceeded: number;
    chunksFailed: number;
    callsFetched: number;
    newCalls: number;
    updatedCalls: number;
    recordingUrlsFound: number;
  }>;
}

export function buildDateChunks(
  from: Date,
  to: Date,
  chunkDays = 7,
  order: "newest" | "oldest" = "newest"
): Array<{ from: Date; to: Date }> {
  const stepMs = Math.max(1, chunkDays) * 24 * 60 * 60 * 1000;
  const chunks: Array<{ from: Date; to: Date }> = [];

  let cursor = from.getTime();
  const end = to.getTime();
  while (cursor < end) {
    const next = Math.min(cursor + stepMs, end);
    chunks.push({ from: new Date(cursor), to: new Date(next) });
    cursor = next;
  }

  return order === "newest" ? chunks.reverse() : chunks;
}

export async function backfillCallsHistory(
  options: BackfillCallsOptions
): Promise<BackfillCallsResult> {
  const tenants = options.account
    ? await getTenantByIdentifier(options.account).then((t) => {
        if (!t || !t.active) {
          throw new Error(`Smartflo account "${options.account}" not found or inactive.`);
        }
        return [t];
      })
    : await listSyncableTenants();

  if (tenants.length === 0) {
    throw new Error("No active syncable Smartflo accounts found.");
  }

  const chunkDays = options.chunkDays ?? 7;
  const chunks = buildDateChunks(options.from, options.to, chunkDays, options.order ?? "newest");

  let chunksSucceeded = 0;
  let chunksFailed = 0;
  let callsFetched = 0;
  let newCalls = 0;
  let updatedCalls = 0;
  let recordingUrlsFound = 0;
  let missingAudio = 0;
  const accountSummaries: BackfillCallsResult["accountSummaries"] = [];

  for (const tenant of tenants) {
    const accountLabel = tenant.slug ?? tenant.name;
    let accSucceeded = 0;
    let accFailed = 0;
    let accFetched = 0;
    let accNew = 0;
    let accUpdated = 0;
    let accRecs = 0;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      try {
        const summary = await syncCallsWindow({
          tenantId: tenant.id,
          from: chunk.from,
          to: chunk.to,
          syncType: "backfill",
          syncAgentsFirst: i === 0,
        });

        chunksSucceeded += 1;
        accSucceeded += 1;
        callsFetched += summary.callsFetched;
        newCalls += summary.newCalls;
        updatedCalls += summary.updatedCalls;
        recordingUrlsFound += summary.recordingUrlsFound;
        missingAudio += summary.missingAudio;

        accFetched += summary.callsFetched;
        accNew += summary.newCalls;
        accUpdated += summary.updatedCalls;
        accRecs += summary.recordingUrlsFound;

        options.onChunkComplete?.({
          account: accountLabel,
          chunkIndex: i + 1,
          totalChunks: chunks.length,
          from: chunk.from,
          to: chunk.to,
          callsFetched: summary.callsFetched,
          newCalls: summary.newCalls,
          updatedCalls: summary.updatedCalls,
          recordingUrlsFound: summary.recordingUrlsFound,
        });
      } catch (err) {
        chunksFailed += 1;
        accFailed += 1;
        const msg = err instanceof Error ? err.message : String(err);
        logger.error(
          { tenantId: tenant.id, account: accountLabel, from: chunk.from, to: chunk.to, err: msg },
          "Backfill chunk failed"
        );
        options.onChunkComplete?.({
          account: accountLabel,
          chunkIndex: i + 1,
          totalChunks: chunks.length,
          from: chunk.from,
          to: chunk.to,
          callsFetched: 0,
          newCalls: 0,
          updatedCalls: 0,
          recordingUrlsFound: 0,
          error: msg,
        });
      }
    }

    accountSummaries.push({
      account: accountLabel,
      tenantId: tenant.id,
      chunksSucceeded: accSucceeded,
      chunksFailed: accFailed,
      callsFetched: accFetched,
      newCalls: accNew,
      updatedCalls: accUpdated,
      recordingUrlsFound: accRecs,
    });
  }

  return {
    accountsProcessed: tenants.length,
    chunksTotal: chunks.length * tenants.length,
    chunksSucceeded,
    chunksFailed,
    callsFetched,
    newCalls,
    updatedCalls,
    recordingUrlsFound,
    missingAudio,
    accountSummaries,
  };
}

export interface BatchWorkerOptions {
  account?: string;
  batchSize?: number;
  downloadConcurrency?: number;
  transcribeConcurrency?: number;
  analyzeConcurrency?: number;
  transcribeOnly?: boolean;
  cleanupAudio?: boolean;
  order?: "newest" | "oldest";
  /**
   * Interleave pending items round-robin across active organizations when no single account is specified.
   * Defaults to true so every chunk makes fair progress across all orgs from latest -> oldest.
   */
  fairPerAccount?: boolean;
  /**
   * Daily audio seconds reserved exclusively for upcoming live calls.
   * Backfill stops once remaining daily audio drops to <= reserveAudioSeconds.
   */
  reserveAudioSeconds?: number;
  /**
   * Daily transcription requests reserved exclusively for upcoming live calls.
   */
  reserveRequests?: number;
  /**
   * Daily LLM analysis tokens reserved exclusively for live/daily calls.
   * Historical analysis stops once remaining daily analysis tokens drop to <= reserveAnalysisTokens.
   */
  reserveAnalysisTokens?: number;
  /**
   * Optional per-run audio seconds cap (e.g. 3000s per serverless chunk to stay well under hourly limits).
   */
  maxAudioSeconds?: number;
  /**
   * Optional wall-clock time budget in milliseconds (e.g. 210000ms for Vercel waitUntil).
   */
  timeBudgetMs?: number;
  /**
   * Exclude calls started within the last N minutes so historical backfill never races with live sync.
   */
  excludeRecentMinutes?: number;
  quotaOverrides?: Partial<QuotaLimits>;
  dryRun?: boolean;
  onItemComplete?: (info: {
    index: number;
    total: number;
    callId: string;
    account?: string;
    status: "ok" | "failed" | "skipped_quota";
    transcribed?: boolean;
    analyzed?: boolean;
    audioSeconds?: number;
    outcome?: string;
    error?: string;
  }) => void;
}

export type BatchStoppedReason =
  | "completed"
  | "daily_limit"
  | "live_reserve"
  | "hourly_limit"
  | "chunk_audio_limit"
  | "time_budget"
  | "dry_run"
  | "no_pending";

export interface BatchWorkerResult {
  totalPendingBefore: number;
  batchTargeted: number;
  processed: number;
  transcribed: number;
  analyzed: number;
  failed: number;
  skippedQuota: number;
  audioSecondsProcessed: number;
  stoppedReason: BatchStoppedReason;
  remainingPending: number;
  perAccount: Record<
    string,
    {
      processed: number;
      transcribed: number;
      failed: number;
      audioSeconds: number;
    }
  >;
  quotaBefore: DailyQuotaStatus;
  quotaAfter: DailyQuotaStatus;
  durationMs: number;
}

/**
 * Interleaves per-tenant pending lists round-robin up to `limit`,
 * preserving each tenant's internal ordering (e.g., newest -> oldest).
 */
export function interleaveFairlyByTenant<T>(
  listsByTenant: T[][],
  limit: number
): T[] {
  const result: T[] = [];
  if (limit <= 0 || listsByTenant.length === 0) return result;
  const cursors = listsByTenant.map(() => 0);

  while (result.length < limit) {
    let addedInRound = false;
    for (let t = 0; t < listsByTenant.length; t++) {
      if (result.length >= limit) break;
      const list = listsByTenant[t]!;
      const idx = cursors[t]!;
      if (idx < list.length) {
        result.push(list[idx]!);
        cursors[t] = idx + 1;
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
  }

  return result;
}

function isPermanentAudioError(err: unknown): boolean {
  if (err instanceof PermanentJobError) return true;
  const status =
    (err as { status?: number; statusCode?: number })?.status ??
    (err as { statusCode?: number })?.statusCode;
  if (status === 400 || status === 413 || status === 415 || status === 422) {
    return true;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("could not process file") ||
    msg.includes("invalid media") ||
    msg.includes("file is empty") ||
    msg.includes("audio file is too short") ||
    msg.includes("unsupported file") ||
    msg.includes("corrupt")
  );
}

export interface OrganizationBackfillProgress {
  tenantId: string;
  name: string;
  slug: string | null;
  active: boolean;
  totalCalls: number;
  answeredCalls: number;
  eligibleRecordings: number;
  transcribedCalls: number;
  analyzedCalls: number;
  pendingTranscriptions: number;
  pendingAudioSeconds: number;
  pendingAudioHours: number;
  percentComplete: number;
  oldestCallAt: string | null;
  newestCallAt: string | null;
  oldestPendingAt: string | null;
  newestPendingAt: string | null;
  oldestTranscribedAt: string | null;
}

export interface BackfillProgressStatus {
  quota: DailyQuotaStatus;
  backfillBudget: {
    reserveAudioSeconds: number;
    reserveRequests: number;
    reserveAnalysisTokens: number;
    dailyBackfillCapAudioSeconds: number;
    dailyBackfillCapAnalysisTokens: number;
    availableBackfillAudioSecondsToday: number;
    availableBackfillRequestsToday: number;
    availableBackfillAnalysisTokensToday: number;
    availableBackfillAnalysesToday: number;
    chunkMaxAudioSeconds: number;
  };
  totals: {
    eligibleRecordings: number;
    transcribedCalls: number;
    pendingTranscriptions: number;
    pendingAudioSeconds: number;
    pendingAudioHours: number;
    percentComplete: number;
    estimatedDaysRemaining: number;
  };
  organizations: OrganizationBackfillProgress[];
}

export async function getBackfillProgressStatus(
  overrides?: Partial<QuotaLimits> & {
    reserveAudioSeconds?: number;
    reserveRequests?: number;
    reserveAnalysisTokens?: number;
  }
): Promise<BackfillProgressStatus> {
  const limits = getDefaultQuotaLimits(overrides);
  const quota = await getDailyQuotaStatus(limits);
  const reserveAudioSeconds =
    overrides?.reserveAudioSeconds ?? env.BACKFILL_LIVE_RESERVE_AUDIO_SECONDS;
  const reserveRequests =
    overrides?.reserveRequests ?? env.BACKFILL_LIVE_RESERVE_REQUESTS;
  const reserveAnalysisTokens =
    overrides?.reserveAnalysisTokens ?? env.BACKFILL_LIVE_RESERVE_ANALYSIS_TOKENS;

  const dailyBackfillCapAudioSeconds = Math.max(
    1,
    limits.dailyAudioSeconds - reserveAudioSeconds
  );
  const dailyBackfillCapAnalysisTokens = Math.max(
    0,
    limits.dailyAnalysisTokens - reserveAnalysisTokens
  );
  const availableBackfillAudioSecondsToday = Math.max(
    0,
    quota.audioSecondsDaily.remaining - reserveAudioSeconds
  );
  const availableBackfillRequestsToday = Math.max(
    0,
    quota.transcriptions.remaining - reserveRequests
  );
  const availableBackfillAnalysisTokensToday = Math.max(
    0,
    quota.analysisTokens.remaining - reserveAnalysisTokens
  );
  const availableBackfillAnalysesToday = Math.min(
    quota.analyses.remaining,
    Math.floor(availableBackfillAnalysisTokensToday / limits.estimatedTokensPerAnalysis)
  );

  const rows = await db.execute(sql`
    SELECT
      t.id AS tenant_id,
      t.name,
      t.slug,
      t.active,
      COUNT(DISTINCT c.id)::int AS total_calls,
      COUNT(DISTINCT c.id) FILTER (WHERE c.status = 'answered')::int AS answered_calls,
      COUNT(DISTINCT r.call_id) FILTER (
        WHERE c.status = 'answered' AND r.status NOT IN ('failed', 'missing')
      )::int AS eligible_recordings,
      COUNT(DISTINCT tr.call_id) FILTER (WHERE tr.status = 'completed')::int AS transcribed_calls,
      COUNT(DISTINCT ca.call_id)::int AS analyzed_calls,
      COUNT(DISTINCT c.id) FILTER (
        WHERE c.status = 'answered'
          AND r.id IS NOT NULL
          AND r.status NOT IN ('failed', 'missing')
          AND tr.id IS NULL
      )::int AS pending_transcriptions,
      COALESCE(SUM(COALESCE(c.answered_seconds, c.duration_seconds, 60)) FILTER (
        WHERE c.status = 'answered'
          AND r.id IS NOT NULL
          AND r.status NOT IN ('failed', 'missing')
          AND tr.id IS NULL
      ), 0)::bigint AS pending_audio_seconds,
      MIN(c.started_at) AS oldest_call_at,
      MAX(c.started_at) AS newest_call_at,
      MIN(c.started_at) FILTER (
        WHERE c.status = 'answered'
          AND r.id IS NOT NULL
          AND r.status NOT IN ('failed', 'missing')
          AND tr.id IS NULL
      ) AS oldest_pending_at,
      MAX(c.started_at) FILTER (
        WHERE c.status = 'answered'
          AND r.id IS NOT NULL
          AND r.status NOT IN ('failed', 'missing')
          AND tr.id IS NULL
      ) AS newest_pending_at,
      MIN(c.started_at) FILTER (WHERE tr.status = 'completed') AS oldest_transcribed_at
    FROM tenants t
    LEFT JOIN calls c ON c.tenant_id = t.id
    LEFT JOIN recordings r ON r.call_id = c.id
    LEFT JOIN transcripts tr ON tr.call_id = c.id AND tr.status = 'completed'
    LEFT JOIN call_analyses ca ON ca.call_id = c.id
    WHERE t.active = true
    GROUP BY t.id, t.name, t.slug, t.active
    ORDER BY pending_transcriptions DESC, total_calls DESC
  `);

  const organizations: OrganizationBackfillProgress[] = rows.rows.map((r) => {
    const row = r as Record<string, unknown>;
    const eligibleRecordings = Number(row.eligible_recordings ?? 0);
    const transcribedCalls = Number(row.transcribed_calls ?? 0);
    const pendingTranscriptions = Number(row.pending_transcriptions ?? 0);
    const pendingAudioSeconds = Number(row.pending_audio_seconds ?? 0);
    const percentComplete =
      eligibleRecordings > 0
        ? Math.round((transcribedCalls / eligibleRecordings) * 1000) / 10
        : 100;

    return {
      tenantId: String(row.tenant_id),
      name: String(row.name),
      slug: row.slug ? String(row.slug) : null,
      active: Boolean(row.active),
      totalCalls: Number(row.total_calls ?? 0),
      answeredCalls: Number(row.answered_calls ?? 0),
      eligibleRecordings,
      transcribedCalls,
      analyzedCalls: Number(row.analyzed_calls ?? 0),
      pendingTranscriptions,
      pendingAudioSeconds,
      pendingAudioHours: Math.round((pendingAudioSeconds / 3600) * 10) / 10,
      percentComplete,
      oldestCallAt: row.oldest_call_at ? new Date(String(row.oldest_call_at)).toISOString() : null,
      newestCallAt: row.newest_call_at ? new Date(String(row.newest_call_at)).toISOString() : null,
      oldestPendingAt: row.oldest_pending_at ? new Date(String(row.oldest_pending_at)).toISOString() : null,
      newestPendingAt: row.newest_pending_at ? new Date(String(row.newest_pending_at)).toISOString() : null,
      oldestTranscribedAt: row.oldest_transcribed_at
        ? new Date(String(row.oldest_transcribed_at)).toISOString()
        : null,
    };
  });

  const totalEligible = organizations.reduce((s, o) => s + o.eligibleRecordings, 0);
  const totalTranscribed = organizations.reduce((s, o) => s + o.transcribedCalls, 0);
  const totalPending = organizations.reduce((s, o) => s + o.pendingTranscriptions, 0);
  const totalPendingAudioSec = organizations.reduce((s, o) => s + o.pendingAudioSeconds, 0);

  return {
    quota,
    backfillBudget: {
      reserveAudioSeconds,
      reserveRequests,
      reserveAnalysisTokens,
      dailyBackfillCapAudioSeconds,
      dailyBackfillCapAnalysisTokens,
      availableBackfillAudioSecondsToday,
      availableBackfillRequestsToday,
      availableBackfillAnalysisTokensToday,
      availableBackfillAnalysesToday,
      chunkMaxAudioSeconds: env.BACKFILL_CHUNK_MAX_AUDIO_SECONDS,
    },
    totals: {
      eligibleRecordings: totalEligible,
      transcribedCalls: totalTranscribed,
      pendingTranscriptions: totalPending,
      pendingAudioSeconds: totalPendingAudioSec,
      pendingAudioHours: Math.round((totalPendingAudioSec / 3600) * 10) / 10,
      percentComplete:
        totalEligible > 0 ? Math.round((totalTranscribed / totalEligible) * 1000) / 10 : 100,
      estimatedDaysRemaining:
        totalPendingAudioSec > 0
          ? Math.ceil(totalPendingAudioSec / dailyBackfillCapAudioSeconds)
          : 0,
    },
    organizations,
  };
}

async function runWithRateLimitRetry<T>(
  fn: () => Promise<T>,
  limiter: RpmRateLimiter,
  onHardLimit: (kind: "daily_limit" | "hourly_limit", message: string) => void,
  maxRetries = 3
): Promise<T> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    await limiter.acquire();
    try {
      return await fn();
    } catch (err) {
      const classified = classifyRateLimitError(err);
      if (classified.kind === "daily_limit" || classified.kind === "hourly_limit") {
        onHardLimit(classified.kind, classified.message);
        throw err;
      }
      if (classified.kind === "minute_limit" && attempt < maxRetries) {
        limiter.backoff(classified.retryAfterMs);
        logger.warn(
          { attempt, retryAfterMs: classified.retryAfterMs },
          "Provider per-minute rate limit hit; backing off and retrying"
        );
        await new Promise((resolve) => setTimeout(resolve, classified.retryAfterMs));
        continue;
      }
      throw err;
    }
  }
  throw new Error("Exhausted rate-limit retries");
}

/**
 * Multi-worker batch processor for historical transcription & AI analysis.
 * Enforces daily request + daily/hourly audio-second limits, live-call quota reservation,
 * per-organization fair interleaving (latest -> oldest), chunk audio caps, and time budgets.
 */
export async function runDailyBatchWorkerPool(
  options: BatchWorkerOptions = {}
): Promise<BatchWorkerResult> {
  const startedAt = Date.now();
  const limits = getDefaultQuotaLimits(options.quotaOverrides);
  const quotaBefore = await getDailyQuotaStatus(limits);

  const reserveAudioSeconds =
    options.reserveAudioSeconds ?? env.BACKFILL_LIVE_RESERVE_AUDIO_SECONDS;
  const reserveRequests =
    options.reserveRequests ?? env.BACKFILL_LIVE_RESERVE_REQUESTS;
  const reserveAnalysisTokens =
    options.reserveAnalysisTokens ?? env.BACKFILL_LIVE_RESERVE_ANALYSIS_TOKENS;

  const activeTenants = options.account
    ? await getTenantByIdentifier(options.account).then((t) => {
        if (!t || !t.active) {
          throw new Error(`Smartflo account "${options.account}" not found or inactive.`);
        }
        return [t];
      })
    : await db.select().from(tenants).where(eq(tenants.active, true));

  const tenantLabelMap = new Map<string, string>();
  for (const t of activeTenants) {
    tenantLabelMap.set(t.id, t.slug ?? t.name);
  }
  const tenantFilterIds = activeTenants.map((t) => t.id);

  if (tenantFilterIds.length === 0) {
    return {
      totalPendingBefore: 0,
      batchTargeted: 0,
      processed: 0,
      transcribed: 0,
      analyzed: 0,
      failed: 0,
      skippedQuota: 0,
      audioSecondsProcessed: 0,
      stoppedReason: "no_pending",
      remainingPending: 0,
      perAccount: {},
      quotaBefore,
      quotaAfter: quotaBefore,
      durationMs: Date.now() - startedAt,
    };
  }

  const baseConditions = [
    inArray(calls.tenantId, tenantFilterIds),
    eq(calls.status, "answered"),
    sql`${recordings.status} != 'failed'`,
    sql`${recordings.status} != 'missing'`,
  ];
  if (options.excludeRecentMinutes && options.excludeRecentMinutes > 0) {
    const cutoff = new Date(Date.now() - options.excludeRecentMinutes * 60 * 1000);
    baseConditions.push(lte(calls.startedAt, cutoff));
  }

  // Count total pending calls matching criteria
  const pendingQueryWhere = options.transcribeOnly
    ? and(
        ...baseConditions,
        sql`not exists (select 1 from transcripts t where t.call_id = ${calls.id} and t.status = 'completed')`
      )
    : and(...baseConditions, isNull(callAnalyses.id));

  const [countRow] = options.transcribeOnly
    ? await db
        .select({ count: sql<number>`count(distinct ${calls.id})::int` })
        .from(calls)
        .innerJoin(recordings, eq(recordings.callId, calls.id))
        .where(pendingQueryWhere)
    : await db
        .select({ count: sql<number>`count(distinct ${calls.id})::int` })
        .from(calls)
        .innerJoin(recordings, eq(recordings.callId, calls.id))
        .leftJoin(callAnalyses, eq(callAnalyses.callId, calls.id))
        .where(pendingQueryWhere);

  const totalPendingBefore = countRow?.count ?? 0;

  if (totalPendingBefore === 0) {
    return {
      totalPendingBefore: 0,
      batchTargeted: 0,
      processed: 0,
      transcribed: 0,
      analyzed: 0,
      failed: 0,
      skippedQuota: 0,
      audioSecondsProcessed: 0,
      stoppedReason: "no_pending",
      remainingPending: 0,
      perAccount: {},
      quotaBefore,
      quotaAfter: quotaBefore,
      durationMs: Date.now() - startedAt,
    };
  }

  // Compute backfill-safe remaining budgets after holding back the live-call reserve
  const availableTranscriptionsForBackfill = Math.max(
    0,
    quotaBefore.transcriptions.remaining - reserveRequests
  );
  const availableAudioDailyForBackfill = Math.max(
    0,
    quotaBefore.audioSecondsDaily.remaining - reserveAudioSeconds
  );
  const availableAnalysisTokensForBackfill = Math.max(
    0,
    quotaBefore.analysisTokens.remaining - reserveAnalysisTokens
  );
  const availableAnalysesForBackfill = Math.min(
    quotaBefore.analyses.remaining,
    Math.floor(availableAnalysisTokensForBackfill / limits.estimatedTokensPerAnalysis)
  );
  const availableAudioHourly = quotaBefore.audioSecondsHourly.remaining;
  const availableChunkAudio =
    options.maxAudioSeconds !== undefined
      ? Math.min(options.maxAudioSeconds, availableAudioDailyForBackfill, availableAudioHourly)
      : Math.min(availableAudioDailyForBackfill, availableAudioHourly);

  // Check if quota or live reserve is already reached before fetching batch
  const blockedByLiveReserve = options.transcribeOnly
    ? quotaBefore.canTranscribe &&
      (availableTranscriptionsForBackfill <= 0 || availableAudioDailyForBackfill <= 0)
    : (quotaBefore.canAnalyze && availableAnalysesForBackfill <= 0) ||
      (quotaBefore.canTranscribe && availableAudioDailyForBackfill <= 0);

  const canDoWork = options.transcribeOnly
    ? quotaBefore.canTranscribe &&
      availableTranscriptionsForBackfill > 0 &&
      availableAudioDailyForBackfill > 0 &&
      availableChunkAudio > 0
    : quotaBefore.canAnalyze &&
      availableAnalysesForBackfill > 0 &&
      availableAudioDailyForBackfill > 0;

  if (!canDoWork) {
    let reason: BatchStoppedReason = "daily_limit";
    if (blockedByLiveReserve) {
      reason = "live_reserve";
    } else if (quotaBefore.audioSecondsHourly.remaining <= 0) {
      reason = "hourly_limit";
    }
    return {
      totalPendingBefore,
      batchTargeted: 0,
      processed: 0,
      transcribed: 0,
      analyzed: 0,
      failed: 0,
      skippedQuota: totalPendingBefore,
      audioSecondsProcessed: 0,
      stoppedReason: reason,
      remainingPending: totalPendingBefore,
      perAccount: {},
      quotaBefore,
      quotaAfter: quotaBefore,
      durationMs: Date.now() - startedAt,
    };
  }

  const maxAffordableByQuota = options.transcribeOnly
    ? availableTranscriptionsForBackfill
    : Math.min(
        availableAnalysesForBackfill,
        Math.max(availableTranscriptionsForBackfill, 1)
      );

  const requestedBatchSize = options.batchSize ?? 200;
  const effectiveLimit = Math.min(requestedBatchSize, Math.max(1, maxAffordableByQuota));
  const orderCol = options.order === "oldest" ? asc(calls.startedAt) : desc(calls.startedAt);
  const useFairInterleave =
    (options.fairPerAccount ?? true) && !options.account && tenantFilterIds.length > 1;

  type PendingItem = {
    callId: string;
    tenantId: string;
    recordingId: string;
    answeredSeconds: number | null;
    durationSeconds: number | null;
    hasTranscript: boolean;
  };

  const fetchPendingForTenants = async (
    ids: string[],
    limit: number
  ): Promise<PendingItem[]> => {
    const conds = [
      inArray(calls.tenantId, ids),
      eq(calls.status, "answered"),
      sql`${recordings.status} != 'failed'`,
      sql`${recordings.status} != 'missing'`,
    ];
    if (options.excludeRecentMinutes && options.excludeRecentMinutes > 0) {
      const cutoff = new Date(Date.now() - options.excludeRecentMinutes * 60 * 1000);
      conds.push(lte(calls.startedAt, cutoff));
    }

    return db
      .select({
        callId: calls.id,
        tenantId: calls.tenantId,
        recordingId: recordings.id,
        answeredSeconds: calls.answeredSeconds,
        durationSeconds: calls.durationSeconds,
        hasTranscript: sql<boolean>`exists (select 1 from transcripts t where t.call_id = ${calls.id} and t.status = 'completed')`,
      })
      .from(calls)
      .innerJoin(recordings, eq(recordings.callId, calls.id))
      .leftJoin(callAnalyses, eq(callAnalyses.callId, calls.id))
      .where(
        options.transcribeOnly
          ? and(
              ...conds,
              sql`not exists (select 1 from transcripts t where t.call_id = ${calls.id} and t.status = 'completed')`
            )
          : and(...conds, isNull(callAnalyses.id))
      )
      .orderBy(orderCol)
      .limit(limit);
  };

  let pendingItems: PendingItem[];
  if (useFairInterleave) {
    // Fetch up to effectiveLimit per active tenant so if one org has fewer items, others seamlessly fill the chunk
    const perTenantLists = await Promise.all(
      tenantFilterIds.map((tid) => fetchPendingForTenants([tid], effectiveLimit))
    );
    pendingItems = interleaveFairlyByTenant(perTenantLists, effectiveLimit);
  } else {
    pendingItems = await fetchPendingForTenants(tenantFilterIds, effectiveLimit);
  }

  if (options.dryRun) {
    return {
      totalPendingBefore,
      batchTargeted: pendingItems.length,
      processed: 0,
      transcribed: 0,
      analyzed: 0,
      failed: 0,
      skippedQuota: 0,
      audioSecondsProcessed: 0,
      stoppedReason: "dry_run",
      remainingPending: totalPendingBefore,
      perAccount: {},
      quotaBefore,
      quotaAfter: quotaBefore,
      durationMs: Date.now() - startedAt,
    };
  }

  // Shared in-memory quota budget tracker (updated atomically in JS single-threaded event loop)
  let remainingTranscriptions = availableTranscriptionsForBackfill;
  let remainingAudioDaily = availableAudioDailyForBackfill;
  let remainingAudioHourly = availableAudioHourly;
  let remainingChunkAudio = options.maxAudioSeconds ?? Number.POSITIVE_INFINITY;
  let remainingAnalyses = availableAnalysesForBackfill;

  let circuitBreaker: "none" | BatchStoppedReason = "none";

  const transcriptionLimiter = new RpmRateLimiter(env.TRANSCRIPTION_RPM_LIMIT);
  const analysisLimiter = new RpmRateLimiter(env.ANALYSIS_RPM_LIMIT);

  const workerCount = Math.max(
    1,
    options.transcribeConcurrency ??
      options.downloadConcurrency ??
      env.TRANSCRIPTION_WORKER_CONCURRENCY
  );

  let nextIdx = 0;
  let completedCount = 0;
  let processed = 0;
  let transcribed = 0;
  let analyzed = 0;
  let failed = 0;
  let skippedQuota = 0;
  let audioSecondsProcessed = 0;
  const perAccount: BatchWorkerResult["perAccount"] = {};

  const getAccountStats = (tenantId: string) => {
    const label = tenantLabelMap.get(tenantId) ?? tenantId;
    if (!perAccount[label]) {
      perAccount[label] = { processed: 0, transcribed: 0, failed: 0, audioSeconds: 0 };
    }
    return { label, stats: perAccount[label]! };
  };

  const cleanupAudio = options.cleanupAudio ?? env.CLEANUP_AUDIO_AFTER_TRANSCRIPTION;

  const worker = async () => {
    while (true) {
      if (circuitBreaker !== "none") break;
      if (options.timeBudgetMs && Date.now() - startedAt >= options.timeBudgetMs) {
        circuitBreaker = "time_budget";
        break;
      }

      const idx = nextIdx++;
      if (idx >= pendingItems.length) break;

      const item = pendingItems[idx]!;
      const { label: accountLabel, stats: accStats } = getAccountStats(item.tenantId);
      const estAudioSec = Math.max(1, item.answeredSeconds ?? item.durationSeconds ?? 60);

      // Reserve quota before starting API work
      const needsTranscription = !item.hasTranscript;
      if (needsTranscription) {
        if (remainingTranscriptions <= 0 || remainingAudioDaily < estAudioSec) {
          circuitBreaker =
            reserveAudioSeconds > 0 || reserveRequests > 0 ? "live_reserve" : "daily_limit";
          skippedQuota += 1;
          options.onItemComplete?.({
            index: ++completedCount,
            total: pendingItems.length,
            callId: item.callId,
            account: accountLabel,
            status: "skipped_quota",
            error:
              circuitBreaker === "live_reserve"
                ? "Daily backfill budget reached (remaining quota reserved for live calls)"
                : "Daily transcription quota budget reached",
          });
          break;
        }
        if (remainingAudioHourly < estAudioSec) {
          circuitBreaker = "hourly_limit";
          skippedQuota += 1;
          options.onItemComplete?.({
            index: ++completedCount,
            total: pendingItems.length,
            callId: item.callId,
            account: accountLabel,
            status: "skipped_quota",
            error: "Hourly transcription audio-seconds budget reached",
          });
          break;
        }
        if (remainingChunkAudio < estAudioSec) {
          circuitBreaker = "chunk_audio_limit";
          skippedQuota += 1;
          options.onItemComplete?.({
            index: ++completedCount,
            total: pendingItems.length,
            callId: item.callId,
            account: accountLabel,
            status: "skipped_quota",
            error: "Per-chunk audio-seconds budget reached",
          });
          break;
        }
        remainingTranscriptions -= 1;
        remainingAudioDaily -= estAudioSec;
        remainingAudioHourly -= estAudioSec;
        remainingChunkAudio -= estAudioSec;
      }

      if (!options.transcribeOnly) {
        if (remainingAnalyses <= 0) {
          circuitBreaker = reserveAnalysisTokens > 0 ? "live_reserve" : "daily_limit";
          skippedQuota += 1;
          options.onItemComplete?.({
            index: ++completedCount,
            total: pendingItems.length,
            callId: item.callId,
            account: accountLabel,
            status: "skipped_quota",
            error:
              reserveAnalysisTokens > 0
                ? "Live-call analysis token reserve reached"
                : "Daily analysis quota budget reached",
          });
          break;
        }
        remainingAnalyses -= 1;
      }

      try {
        let didTranscribe = false;
        let actualAudioSec = estAudioSec;

        if (needsTranscription) {
          await downloadAndValidateRecording(item.recordingId);
          const tr = await runWithRateLimitRetry(
            () => transcribeCallRecording(item.callId, { cleanupAudio }),
            transcriptionLimiter,
            (kind) => {
              circuitBreaker = kind;
            }
          );
          didTranscribe = true;
          transcribed += 1;
          accStats.transcribed += 1;
          actualAudioSec = tr.durationSeconds ?? estAudioSec;
          audioSecondsProcessed += actualAudioSec;
          accStats.audioSeconds += actualAudioSec;
          // Reconcile actual vs estimated audio seconds
          const diff = actualAudioSec - estAudioSec;
          remainingAudioDaily -= diff;
          remainingAudioHourly -= diff;
          remainingChunkAudio -= diff;
        }

        let didAnalyze = false;
        let outcome: string | undefined;
        if (!options.transcribeOnly) {
          const an = await runWithRateLimitRetry(
            () => analyzeCallTranscript(item.callId),
            analysisLimiter,
            (kind) => {
              circuitBreaker = kind;
            }
          );
          didAnalyze = true;
          analyzed += 1;
          outcome = an.callOutcome;
        }

        processed += 1;
        accStats.processed += 1;
        options.onItemComplete?.({
          index: ++completedCount,
          total: pendingItems.length,
          callId: item.callId,
          account: accountLabel,
          status: "ok",
          transcribed: didTranscribe,
          analyzed: didAnalyze,
          audioSeconds: actualAudioSec,
          outcome,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const classified = classifyRateLimitError(err);
        if (classified.kind === "daily_limit" || classified.kind === "hourly_limit") {
          circuitBreaker = classified.kind;
          skippedQuota += 1;
          options.onItemComplete?.({
            index: ++completedCount,
            total: pendingItems.length,
            callId: item.callId,
            account: accountLabel,
            status: "skipped_quota",
            error: msg,
          });
          break;
        }
        if (isPermanentAudioError(err)) {
          // Mark corrupted/unplayable recording as failed so future chunks don't retry it forever
          await db
            .update(recordings)
            .set({ status: "failed", lastError: msg.slice(0, 500), updatedAt: new Date() })
            .where(eq(recordings.id, item.recordingId))
            .catch(() => undefined);
        }
        failed += 1;
        accStats.failed += 1;
        options.onItemComplete?.({
          index: ++completedCount,
          total: pendingItems.length,
          callId: item.callId,
          account: accountLabel,
          status: "failed",
          error: msg,
        });
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const quotaAfter = await getDailyQuotaStatus(limits);
  const stoppedReason: BatchStoppedReason =
    circuitBreaker !== "none" ? circuitBreaker : "completed";

  return {
    totalPendingBefore,
    batchTargeted: pendingItems.length,
    processed,
    transcribed,
    analyzed,
    failed,
    skippedQuota,
    audioSecondsProcessed,
    stoppedReason,
    remainingPending: Math.max(0, totalPendingBefore - processed),
    perAccount,
    quotaBefore,
    quotaAfter,
    durationMs: Date.now() - startedAt,
  };
}

