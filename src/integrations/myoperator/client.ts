import { env } from "../../config/env.js";
import { MyOperatorApiError } from "../../utils/errors.js";
import { logger } from "../../utils/logger.js";
import type { SmartFlowAgent, SmartFlowCall } from "../smartflow/types.js";
import type { TelephonyClient } from "../telephony.js";
import { extractMyOperatorFilename, mapMyOperatorSearchLog, mapMyOperatorUser } from "./mappers.js";
import type {
  MyOperatorGetUsersResponse,
  MyOperatorRawSearchLog,
  MyOperatorRecordingLinkResponse,
  MyOperatorSearchResponse,
} from "./types.js";

export interface MyOperatorGetCallsParams {
  from: Date;
  to: Date;
  offset?: number;
  limit?: number;
  filters?: string;
}

export interface MyOperatorGetCallsResult {
  calls: SmartFlowCall[];
  offset: number;
  limit: number;
  totalCount: number;
  hasMore: boolean;
}

export class MyOperatorClient implements TelephonyClient {
  public readonly provider = "myoperator" as const;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly minIntervalMs: number;
  private lastRequestAt = 0;

  constructor(options: { baseUrl?: string; token: string; rps?: number }) {
    this.baseUrl = (options.baseUrl ?? env.MYOPERATOR_BASE_URL).replace(/\/+$/, "");
    this.token = options.token.trim();
    if (!this.token) {
      throw new MyOperatorApiError("MyOperator API token is required.", 401);
    }
    const rps = options.rps ?? env.MYOPERATOR_RATE_LIMIT_RPS;
    this.minIntervalMs = Math.ceil(1000 / Math.max(1, rps));
  }

  private async throttle(): Promise<void> {
    const now = Date.now();
    const wait = this.lastRequestAt + this.minIntervalMs - now;
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    this.lastRequestAt = Date.now();
  }

  private async request<T extends { status?: string; code?: number; message?: string }>(
    method: "GET" | "POST",
    path: string,
    params: Record<string, string | number | undefined>
  ): Promise<T> {
    const maxAttempts = 3;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await this.throttle();

      let url = `${this.baseUrl}${path}`;
      const headers: Record<string, string> = { Accept: "application/json" };
      let body: string | undefined;

      const entries = new URLSearchParams();
      entries.set("token", this.token);
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== "") {
          entries.set(k, String(v));
        }
      }

      if (method === "GET") {
        url = `${url}?${entries.toString()}`;
      } else {
        headers["Content-Type"] = "application/x-www-form-urlencoded";
        body = entries.toString();
      }

      const response = await fetch(url, { method, headers, body });

      if (response.ok) {
        const json = (await response.json()) as T;
        // MyOperator often returns HTTP 200 with { status: "error", code: 400/404, message: "..." }
        if (json && typeof json === "object" && json.status === "error") {
          const code = typeof json.code === "number" ? json.code : 400;
          const err = new MyOperatorApiError(
            `MyOperator API error ${code} on ${path}: ${json.message ?? "Unknown error"}`,
            code
          );
          if (attempt < maxAttempts && (code === 429 || code >= 500)) {
            lastError = err;
          } else {
            throw err;
          }
        } else {
          return json;
        }
      } else {
        const bodyText = await response.text().catch(() => "");
        const err = new MyOperatorApiError(
          `MyOperator API error ${response.status} on ${path}: ${bodyText.slice(0, 300)}`,
          response.status
        );
        lastError = err;
        const shouldRetry = attempt < maxAttempts && (response.status === 429 || response.status >= 500);
        if (!shouldRetry) {
          throw err;
        }
      }

      const backoffMs = 500 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250);
      logger.warn({ path, attempt, backoffMs }, "Retrying MyOperator API request");
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }

    throw lastError;
  }

  /**
   * Fetch a single page of call logs via POST /search.
   */
  async getCallsPage(params: MyOperatorGetCallsParams): Promise<MyOperatorGetCallsResult> {
    const offset = params.offset ?? 0;
    const limit = Math.min(params.limit ?? 100, 100);

    const fromUnix = Math.floor(params.from.getTime() / 1000);
    const toUnix = Math.floor(params.to.getTime() / 1000);

    const res = await this.request<MyOperatorSearchResponse>("POST", "/search", {
      from: fromUnix,
      to: toUnix,
      log_from: offset,
      page_size: limit,
      filters: params.filters,
    });

    let rawRecords: MyOperatorRawSearchLog[] = [];
    let totalCount = 0;

    if (Array.isArray(res.data)) {
      rawRecords = res.data;
      totalCount = res.total ?? res.count ?? rawRecords.length;
    } else if (res.data && typeof res.data === "object") {
      rawRecords = res.data.hits ?? res.data.logs ?? [];
      const rawTotal = res.data.total;
      totalCount =
        typeof rawTotal === "number"
          ? rawTotal
          : typeof rawTotal === "object" && rawTotal && typeof rawTotal.value === "number"
            ? rawTotal.value
            : (res.total ?? res.count ?? rawRecords.length);
    } else if (Array.isArray(res.hits)) {
      rawRecords = res.hits;
      totalCount = res.total ?? res.count ?? rawRecords.length;
    }

    const calls: SmartFlowCall[] = [];
    for (const raw of rawRecords) {
      try {
        calls.push(mapMyOperatorSearchLog(raw));
      } catch (err) {
        logger.warn({ err }, "Skipping malformed MyOperator call log record");
      }
    }

    const hasMore = rawRecords.length >= limit && (totalCount === 0 || offset + rawRecords.length < totalCount);

    return {
      calls,
      offset,
      limit,
      totalCount: Math.max(totalCount, offset + calls.length),
      hasMore,
    };
  }

  /**
   * Fetch all call logs across pages for a bounded date range.
   */
  async getAllCalls(params: {
    from: Date;
    to: Date;
    timezone?: string;
    maxPages?: number;
  }): Promise<SmartFlowCall[]> {
    const all: SmartFlowCall[] = [];
    const maxPages = params.maxPages ?? 100;
    const limit = 100;
    let offset = 0;

    for (let page = 0; page < maxPages; page++) {
      const res = await this.getCallsPage({
        from: params.from,
        to: params.to,
        offset,
        limit,
      });
      all.push(...res.calls);
      if (!res.hasMore || res.calls.length === 0) break;
      offset += limit;
    }

    return all;
  }

  /**
   * Fetch users/agents from GET /user.
   */
  async getAgents(): Promise<SmartFlowAgent[]> {
    const agents: SmartFlowAgent[] = [];
    const pageSize = 100;

    for (let page = 1; page <= 50; page++) {
      const res = await this.request<MyOperatorGetUsersResponse>("GET", "/user", {
        page,
        "page-size": pageSize,
      });

      const list = Array.isArray(res.data) ? res.data : [];
      if (list.length === 0) break;

      for (const raw of list) {
        try {
          agents.push(mapMyOperatorUser(raw));
        } catch (err) {
          logger.warn({ err }, "Skipping malformed MyOperator user record");
        }
      }

      if (!res.next_page || list.length < pageSize) break;
    }

    return agents;
  }

  /**
   * Resolves a temporary HTTPS download URL for a MyOperator recording filename
   * via GET /recordings/link?token=...&file=<filename>.
   */
  async resolveRecordingUrl(recordingRef: string): Promise<string> {
    const trimmed = recordingRef.trim();
    if (trimmed.startsWith("https://")) {
      return trimmed;
    }
    const file = extractMyOperatorFilename(trimmed);
    if (!file) {
      throw new MyOperatorApiError("Missing MyOperator recording filename.", 400);
    }

    const res = await this.request<MyOperatorRecordingLinkResponse>("GET", "/recordings/link", {
      file,
    });

    if (!res.url || !res.url.startsWith("https://")) {
      throw new MyOperatorApiError(
        `MyOperator recording link API returned invalid URL for file "${file}".`,
        502
      );
    }

    return res.url;
  }
}

