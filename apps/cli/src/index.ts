import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { createAuditStore } from "../../../packages/audit-store/src/index.js";
import { createDigestStore } from "../../../packages/digest-store/src/index.js";
import { OctokitGithubClient } from "../../../packages/github-client/src/index.js";
import { digestValidationCheck } from "../../../packages/publication-planner/src/index.js";
import { calculatePilotMetrics } from "../../../packages/pilot-metrics/src/index.js";
import { loadRepositoryInventory } from "../../../packages/repository-discovery/src/index.js";
import { runDashboardSync } from "../../dashboard-sync-runner/src/index.js";
import { runDailyDigest } from "../../digest-runner/src/index.js";
import { runInspection } from "../../scheduler-runner/src/index.js";

export async function runCli(args: string[] = process.argv.slice(2)): Promise<void> {
  const [command] = args;
  switch (command) {
    case "doctor":
      await doctor();
      return;
    case "scan":
      await runInspection();
      return;
    case "sync":
      await runDashboardSync();
      return;
    case "pilot-report":
      await pilotReport();
      return;
    case "digest":
      await digest(args.slice(1));
      return;
    default:
      process.stdout.write("Usage: repository-steward <doctor|scan|sync|pilot-report|digest --observe|--publish|--reconcile|--status|--retry OWNER/REPO YYYY-MM-DD>\n");
      if (command) {
        process.exitCode = 2;
      }
  }
}

async function digest(args: string[]): Promise<void> {
  const [option] = args;
  if (option === "--status") {
    const store = createDigestStore(process.env.DATABASE_URL);
    await store.initialize();
    try {
      const rows = await store.listPublications(2147483647);
      const latest = rows.map(r => r.logical_date).sort().at(-1);
      const pending = rows.filter(r => r.logical_date === latest || !["merged","declined","superseded","no_change"].includes(r.state));
      console.log(JSON.stringify({ latest, queued: pending.filter(r => r.state === "queued").length, publications: pending }, null, 2));
    } finally { await store.close(); }
    return;
  }
  if (!option || !["--observe","--publish","--reconcile","--retry"].includes(option)) throw new Error("Unknown digest command.");
  const mode = option === "--observe" ? "observe" : process.env.REPOSITORY_STEWARD_DIGEST_MODE;
  if (option !== "--observe" && mode !== "draft" && mode !== "active") throw new Error("Publication requires draft or active mode.");
  const [, repository, date] = args;
  if (option === "--retry" && (!repository || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      new Date(date).toISOString().slice(0,10) !== date)) {
    throw new Error("Use digest --retry OWNER/REPO YYYY-MM-DD");
  }
  const result = await runDailyDigest({
    mode: mode === "active" || mode === "draft" ? mode : "observe",
    operation: option === "--reconcile" ? "reconcile" : option === "--retry" ? "retry" : "daily",
    ...(option === "--retry" && repository && date ? { repository, logicalDate: date } : {}),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.publications.some(r => r.state === "failed")) process.exitCode = 1;
}

async function pilotReport(): Promise<void> {
  const store = createAuditStore(process.env.DATABASE_URL?.trim() || undefined);
  await store.initialize();
  try {
    const metrics = calculatePilotMetrics(await store.loadLedgers());
    process.stdout.write(`${JSON.stringify(metrics, null, 2)}\n`);
  } finally {
    await store.close?.();
  }
}

async function doctor(): Promise<void> {
  const checks: Array<{ check: string; status: "pass" | "warn"; detail: string }> = [];
  if (parseBoolean(process.env.REPOSITORY_STEWARD_MUTATIONS_ENABLED, false)) {
    throw new Error("Source-repository mutations must remain disabled until the pilot gate is explicitly approved.");
  }
  checks.push({ check: "mutation gate", status: "pass", detail: "disabled" });

  const inventoryPath = process.env.REPOSITORY_STEWARD_INVENTORY_PATH ?? "examples/hrwatts/repositories.json";
  const inventory = await loadRepositoryInventory(inventoryPath);
  checks.push({ check: "inventory", status: "pass", detail: `${inventory.length} repositories` });

  const store = createAuditStore(process.env.DATABASE_URL?.trim() || undefined);
  await store.initialize();
  await store.close?.();
  checks.push({ check: "audit store", status: "pass", detail: "initialized" });

  const digestStore = createDigestStore(process.env.DATABASE_URL?.trim() || undefined);
  await digestStore.initialize();
  await digestStore.close();
  const digestRepositories = inventory.filter((item) => item.daily_digest?.enabled);
  checks.push({ check: "digest store", status: "pass", detail: `${digestRepositories.length} repositories enabled` });

  const appId = process.env.GITHUB_APP_ID?.trim();
  const privateKey = process.env.GITHUB_PRIVATE_KEY?.trim();
  const defaultInstallationId = process.env.GITHUB_INSTALLATION_ID?.trim();
  const firstInstallationId = inventory[0]?.installation_id?.toString() ?? defaultInstallationId;
  const hasCompleteAppAuth = Boolean(appId && privateKey && firstInstallationId);
  const hasPartialAppAuth = Boolean(appId) !== Boolean(privateKey);
  if (hasPartialAppAuth) {
    throw new Error("GitHub App authentication is incomplete; set all three app credential variables.");
  }

  const allowAnonymous = parseBoolean(
    process.env.REPOSITORY_STEWARD_ALLOW_ANONYMOUS_READ_FALLBACK,
    false,
  );
  const token = process.env.GITHUB_TOKEN?.trim();
  if (!hasCompleteAppAuth && !token && !allowAnonymous) {
    throw new Error("Configure GitHub App credentials, GITHUB_TOKEN, or explicit anonymous read fallback.");
  }

  const client = new OctokitGithubClient({
    ...(token ? { token } : {}),
    ...(hasCompleteAppAuth
      ? {
          appId: appId!,
          privateKey: privateKey!,
          installationId: firstInstallationId!,
        }
      : {}),
    allowAnonymousReadFallback: allowAnonymous,
  });
  const [owner, repo] = inventory[0]?.name.split("/") ?? [];
  if (owner && repo) {
    await client.getRepository(owner, repo);
    checks.push({ check: "GitHub read", status: "pass", detail: inventory[0]?.name ?? "repository" });
  }

  const dashboardConfigured = Boolean(
    process.env.DASHBOARD_ISSUE_REPO && process.env.DASHBOARD_ISSUE_NUMBER,
  );
  checks.push({
    check: "dashboard",
    status: dashboardConfigured ? "pass" : "warn",
    detail: dashboardConfigured ? "configured" : "scan-only mode",
  });

  const digestMode = process.env.REPOSITORY_STEWARD_DIGEST_MODE?.trim() || "observe";
  if (!["observe", "draft", "active"].includes(digestMode)) {
    throw new Error("REPOSITORY_STEWARD_DIGEST_MODE must be observe, draft, or active.");
  }
  if (digestMode !== "observe" && digestRepositories.length > 0) {
    const appId = process.env.GITHUB_APP_ID?.trim();
    const privateKey = process.env.GITHUB_PRIVATE_KEY?.trim();
    if (!appId || !privateKey) throw new Error("Digest publication requires GITHUB_APP_ID and GITHUB_PRIVATE_KEY.");
    for (const repository of digestRepositories) {
      const installationId = repository.installation_id?.toString() ?? process.env.GITHUB_INSTALLATION_ID?.trim();
      if (!installationId) throw new Error(`Digest publication requires an installation ID for ${repository.name}.`);
      const publicationClient = new OctokitGithubClient({ appId, privateKey, installationId });
      const [digestOwner, digestRepo] = repository.name.split("/");
      if (!digestOwner || !digestRepo || !repository.daily_digest) continue;
      const details = await publicationClient.getRepository(digestOwner, digestRepo);
      if (digestMode === "active") {
        const readiness = await publicationClient.getPublicationReadiness(
          digestOwner,
          digestRepo,
          details.defaultBranch,
          repository.daily_digest.reviewer,
          digestValidationCheck,
        );
        if (readiness.failures.length > 0) {
          throw new Error(`${repository.name} publication preflight failed: ${readiness.failures.join("; ")}`);
        }
      }
    }
  }
  checks.push({ check: "digest mode", status: digestMode === "active" ? "pass" : "warn", detail: digestMode });

  for (const check of checks) {
    process.stdout.write(`${check.status.toUpperCase()} ${check.check}: ${check.detail}\n`);
  }
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  return value === undefined ? fallback : ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`ERROR ${message}\n`);
    process.exitCode = 1;
  });
}
