import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Pool, type PoolClient } from "pg";
import pino from "pino";

import { runDashboardPublicationRefresh, runDashboardSync } from "../../dashboard-sync-runner/src/index.js";
import { runDailyDigest } from "../../digest-runner/src/index.js";
import { runInspection } from "../../scheduler-runner/src/index.js";

const logger = pino({ name: "repository-steward-daemon" });
const schedulerLockName = "repository-steward:scheduler";

type DaemonState = {
  running: boolean;
  lastStartedAt: string | null;
  lastCompletedAt: string | null;
  lastRunId: string | null;
  lastError: string | null;
  lastDigestAt: string | null;
  lastDigestError: string | null;
  nextDigestAt: string | null;
};

export async function runDaemon(): Promise<void> {
  const intervalMinutes = positiveNumber(
    process.env.REPOSITORY_STEWARD_SCAN_INTERVAL_MINUTES,
    720,
  );
  const port = positiveInteger(process.env.HEALTH_PORT, 3001);
  const runOnce = parseBoolean(process.env.REPOSITORY_STEWARD_RUN_ONCE, false);
  const digestTimezone = process.env.REPOSITORY_STEWARD_DIGEST_TIMEZONE?.trim() || "America/Chicago";
  const digestTime = parseDailyTime(process.env.REPOSITORY_STEWARD_DIGEST_TIME ?? "06:30");
  const state: DaemonState = {
    running: false,
    lastStartedAt: null,
    lastCompletedAt: null,
    lastRunId: null,
    lastError: null,
    lastDigestAt: null,
    lastDigestError: null,
    nextDigestAt: runOnce ? new Date().toISOString() : initialDailyOccurrence(new Date(), digestTimezone, digestTime).toISOString(),
  };
  const shutdown = new AbortController();

  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (path !== "/healthz" && path !== "/readyz") {
      response.statusCode = 404;
      response.end("Not Found");
      return;
    }

    const inspectionReady = state.lastError === null || state.lastCompletedAt !== null;
    const digestReady = state.lastDigestError === null || state.lastDigestAt !== null;
    const ready = inspectionReady && digestReady;
    response.statusCode = path === "/readyz" && !ready ? 503 : 200;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ status: "ok", ...state }));
  });
  server.listen(port);
  logger.info({ port, intervalMinutes, digestTimezone, digestTime: process.env.REPOSITORY_STEWARD_DIGEST_TIME ?? "06:30" }, "scheduler daemon started");

  const stop = (): void => {
    shutdown.abort();
    server.close();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  if (runOnce) {
    await runCycle(state);
    await runDigestCycle(state);
  } else {
    let nextScanAt = new Date();
    while (!shutdown.signal.aborted) {
      const now = new Date();
      if (now >= nextScanAt) {
        await runCycle(state);
        nextScanAt = new Date(Date.now() + intervalMinutes * 60_000);
      }
      const nextDigest = state.nextDigestAt ? new Date(state.nextDigestAt) : null;
      if (nextDigest && new Date() >= nextDigest) {
        await runDigestCycle(state);
        state.nextDigestAt = nextDailyOccurrence(new Date(), digestTimezone, digestTime).toISOString();
      }
      const wakeAt = Math.min(nextScanAt.getTime(), state.nextDigestAt ? new Date(state.nextDigestAt).getTime() : Number.POSITIVE_INFINITY);
      await delay(Math.max(1_000, wakeAt - Date.now()), shutdown.signal);
    }
  }

  server.close();
}

async function runDigestCycle(state: DaemonState): Promise<void> {
  let lock: { client: PoolClient; pool: Pool } | null = null;
  try {
    lock = await acquireSchedulerLock(process.env.DATABASE_URL);
    if (process.env.DATABASE_URL?.startsWith("postgres") && !lock) {
      logger.info("another scheduler owns the advisory lock; skipping digest cycle");
      return;
    }
    const result = await runDailyDigest();
    if (process.env.DASHBOARD_ISSUE_REPO && process.env.DASHBOARD_ISSUE_NUMBER) {
      await runDashboardPublicationRefresh();
    }
    if (result.publications.some(r => r.state === "failed")) throw new Error("Digest publication failed.");
    state.lastDigestAt = new Date().toISOString();
    state.lastDigestError = null;
    logger.info({ logicalDate: result.logicalDate, publications: result.publications.length }, "daily digest cycle completed");
  } catch (error) {
    state.lastDigestError = error instanceof Error ? error.message : String(error);
    logger.error({ err: error }, "daily digest cycle failed");
  } finally {
    if (lock) {
      await lock.client.query("SELECT pg_advisory_unlock(hashtext($1))", [schedulerLockName]);
      lock.client.release();
      await lock.pool.end();
    }
  }
}

async function runCycle(state: DaemonState): Promise<void> {
  if (state.running) {
    return;
  }

  state.running = true;
  state.lastStartedAt = new Date().toISOString();
  let lock: { client: PoolClient; pool: Pool } | null = null;
  try {
    lock = await acquireSchedulerLock(process.env.DATABASE_URL);
    if (process.env.DATABASE_URL?.startsWith("postgres") && !lock) {
      logger.info("another scheduler owns the advisory lock; skipping cycle");
      return;
    }

    const run = await runInspection();
    state.lastRunId = run.id;
    if (process.env.DASHBOARD_ISSUE_REPO && process.env.DASHBOARD_ISSUE_NUMBER) {
      await runDashboardSync();
    }
    state.lastCompletedAt = new Date().toISOString();
    state.lastError = null;
    logger.info({ runId: run.id, findingCount: run.findings.length }, "inspection cycle completed");
  } catch (error) {
    state.lastError = error instanceof Error ? error.message : String(error);
    logger.error({ err: error }, "inspection cycle failed");
  } finally {
    if (lock) {
      await lock.client.query("SELECT pg_advisory_unlock(hashtext($1))", [schedulerLockName]);
      lock.client.release();
      await lock.pool.end();
    }
    state.running = false;
  }
}

async function acquireSchedulerLock(databaseUrl: string | undefined): Promise<{
  client: PoolClient;
  pool: Pool;
} | null> {
  if (!databaseUrl?.startsWith("postgres")) {
    return null;
  }

  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  const result = await client.query<{ acquired: boolean }>(
    "SELECT pg_try_advisory_lock(hashtext($1)) AS acquired",
    [schedulerLockName],
  );
  if (!result.rows[0]?.acquired) {
    client.release();
    await pool.end();
    return null;
  }
  return { client, pool };
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error("REPOSITORY_STEWARD_SCAN_INTERVAL_MINUTES must be positive.");
  }
  return parsed;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error("HEALTH_PORT must be a positive integer.");
  }
  return parsed;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  return value === undefined ? fallback : ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function parseDailyTime(value: string): { hour: number; minute: number } {
  const match = value.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) throw new Error("REPOSITORY_STEWARD_DIGEST_TIME must use 24-hour HH:MM format.");
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function nextDailyOccurrence(
  after: Date,
  timezone: string,
  time: { hour: number; minute: number },
): Date {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const candidate = new Date(after.getTime() + 60_000 - (after.getTime() % 60_000));
  for (let offset = 0; offset < 27 * 60; offset += 1) {
    const value = new Date(candidate.getTime() + offset * 60_000);
    const parts = Object.fromEntries(formatter.formatToParts(value).map((part) => [part.type, part.value]));
    if (Number(parts.hour) === time.hour && Number(parts.minute) === time.minute) return value;
  }
  throw new Error(`Could not calculate the next daily digest time in ${timezone}.`);
}

export function initialDailyOccurrence(
  now: Date,
  timezone: string,
  time: { hour: number; minute: number },
): Date {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(formatter.formatToParts(now).map((part) => [part.type, part.value]));
  const localMinutes = Number(parts.hour) * 60 + Number(parts.minute);
  return localMinutes >= time.hour * 60 + time.minute ? now : nextDailyOccurrence(now, timezone, time);
}

async function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolveDelay) => {
    const timeout = setTimeout(resolveDelay, milliseconds);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timeout);
        resolveDelay();
      },
      { once: true },
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runDaemon().catch((error: unknown) => {
    logger.fatal({ err: error }, "scheduler daemon terminated");
    process.exitCode = 1;
  });
}
