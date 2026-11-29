import { env } from "../config/env.js";
import { closeDb } from "../db/client.js";
import { backfillCallsHistory, buildDateChunks } from "../services/backfill.service.js";
import { getDayBoundsUtc, getTodayYmd } from "../utils/dates.js";

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1]!.startsWith("--")) {
    return process.argv[idx + 1];
  }
  return undefined;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function subtractDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

async function runRemoteBackfill(params: {
  remoteUrl: string;
  account?: string;
  from: Date;
  to: Date;
  chunkDays: number;
  order: "newest" | "oldest";
}) {
  const apiKey = parseArg("--api-key") ?? env.MCP_API_KEY;
  if (!apiKey) {
    throw new Error("MCP_API_KEY (or --api-key) is required for --remote backfill.");
  }
  const baseUrl = params.remoteUrl.replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };

  let accounts: string[];
  if (params.account) {
    accounts = [params.account];
  } else {
    const accRes = await fetch(`${baseUrl}/api/v1/accounts`, { headers });
    if (!accRes.ok) {
      throw new Error(`Failed to list remote accounts: HTTP ${accRes.status}`);
    }
    const accData = (await accRes.json()) as {
      accounts: Array<{ slug?: string; name: string; active: boolean; hasSmartfloCredentials: boolean }>;
    };
    accounts = accData.accounts
      .filter((a) => a.active && a.hasSmartfloCredentials)
      .map((a) => a.slug ?? a.name);
  }

  const chunks = buildDateChunks(params.from, params.to, params.chunkDays, params.order);
  let totalFetched = 0;
  let totalNew = 0;
  let totalUpdated = 0;
  let totalRecs = 0;
  let succeeded = 0;
  let failed = 0;

  for (const acc of accounts) {
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const f = chunk.from.toISOString().slice(0, 10);
      const t = chunk.to.toISOString().slice(0, 10);
      try {
        const res = await fetch(`${baseUrl}/api/v1/sync/calls`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            account: acc,
            from: chunk.from.toISOString(),
            to: chunk.to.toISOString(),
          }),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        }
        const summary = (await res.json()) as {
          callsFetched: number;
          newCalls: number;
          updatedCalls: number;
          recordingUrlsFound: number;
        };
        succeeded += 1;
        totalFetched += summary.callsFetched;
        totalNew += summary.newCalls;
        totalUpdated += summary.updatedCalls;
        totalRecs += summary.recordingUrlsFound;
        console.log(
          `[${acc}] Chunk ${i + 1}/${chunks.length} (${f}..${t}) | fetched=${summary.callsFetched} new=${summary.newCalls} updated=${summary.updatedCalls} recs=${summary.recordingUrlsFound}`
        );
      } catch (err) {
        failed += 1;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[${acc}] Chunk ${i + 1}/${chunks.length} (${f}..${t}) FAILED: ${msg}`);
      }
    }
  }

  console.log("\n=== Remote Backfill Summary ===");
  console.log(`Remote URL:         ${baseUrl}`);
  console.log(`Accounts processed: ${accounts.join(", ")}`);
  console.log(`Chunks succeeded:   ${succeeded}/${chunks.length * accounts.length} (failed: ${failed})`);
  console.log(`Total calls fetched:${totalFetched}`);
  console.log(`New calls stored:   ${totalNew}`);
  console.log(`Updated calls:      ${totalUpdated}`);
  console.log(`Recording URLs:     ${totalRecs}`);
}

async function main() {
  const tz = "Asia/Kolkata";
  const remoteUrl = parseArg("--remote");
  const account = parseArg("--account");
  const allAccounts = hasFlag("--all-accounts") || !account;
  const chunkDays = Math.max(1, Number(parseArg("--chunk-days") ?? (remoteUrl ? 5 : 7)));
  const order = parseArg("--order") === "oldest" ? "oldest" : "newest";

  const monthsArg = parseArg("--months");
  const daysArg = parseArg("--days");
  const toYmd = parseArg("--to") ?? getTodayYmd(tz);
  const fromYmd =
    parseArg("--from") ??
    subtractDaysYmd(
      toYmd,
      daysArg ? Number(daysArg) : Math.round((monthsArg ? Number(monthsArg) : 6) * 30.5)
    );

  const fromBounds = getDayBoundsUtc(fromYmd, tz);
  const toBounds = getDayBoundsUtc(toYmd, tz);

  console.log("=== SmartFlow Historical Call Backfill ===");
  console.log(`Target:     ${remoteUrl ?? "local DATABASE_URL"}`);
  console.log(`Account:    ${account ?? "all active accounts"}`);
  console.log(`Date range: ${fromYmd} to ${toYmd} (${tz})`);
  console.log(`Chunk size: ${chunkDays} day(s) | Order: ${order}`);
  console.log("");

  if (remoteUrl) {
    await runRemoteBackfill({
      remoteUrl,
      account,
      from: fromBounds.from,
      to: toBounds.to,
      chunkDays,
      order,
    });
    return;
  }

  const result = await backfillCallsHistory({
    account,
    allAccounts,
    from: fromBounds.from,
    to: toBounds.to,
    chunkDays,
    order,
    onChunkComplete: (info) => {
      const f = info.from.toISOString().slice(0, 10);
      const t = info.to.toISOString().slice(0, 10);
      if (info.error) {
        console.error(
          `[${info.account}] Chunk ${info.chunkIndex}/${info.totalChunks} (${f}..${t}) FAILED: ${info.error}`
        );
      } else {
        console.log(
          `[${info.account}] Chunk ${info.chunkIndex}/${info.totalChunks} (${f}..${t}) | fetched=${info.callsFetched} new=${info.newCalls} updated=${info.updatedCalls} recs=${info.recordingUrlsFound}`
        );
      }
    },
  });

  console.log("\n=== Backfill Summary ===");
  console.log(`Accounts processed: ${result.accountsProcessed}`);
  console.log(`Chunks succeeded:   ${result.chunksSucceeded}/${result.chunksTotal} (failed: ${result.chunksFailed})`);
  console.log(`Total calls fetched:${result.callsFetched}`);
  console.log(`New calls stored:   ${result.newCalls}`);
  console.log(`Updated calls:      ${result.updatedCalls}`);
  console.log(`Recording URLs:     ${result.recordingUrlsFound}`);
  console.log(`Missing audio URLs: ${result.missingAudio}`);
}

main()
  .catch((err) => {
    console.error("Backfill failed:", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
