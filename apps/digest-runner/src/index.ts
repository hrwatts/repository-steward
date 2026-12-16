import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { normalizeSnapshot } from "../../../packages/content-normalizer/src/index.js";
import {
  buildDigestPublicationPlan,
  digestPlanEvidencePath,
  selectDigestItems,
  verifyDigestPlan,
} from "../../../packages/digest-renderer/src/index.js";
import { createDigestStore, type DigestStore } from "../../../packages/digest-store/src/index.js";
import { OctokitGithubClient, type DigestGithubClient } from "../../../packages/github-client/src/index.js";
import {
  assertDigestPlanSafe,
  digestConfigurationHash,
  digestValidationCheck,
  makePublicationKey,
} from "../../../packages/publication-planner/src/index.js";
import { loadRepositoryInventory, inspectRepositorySnapshot } from "../../../packages/repository-discovery/src/index.js";
import { resolveRepositoryPolicy } from "../../../packages/policy-engine/src/index.js";
import { collectConfiguredSources } from "../../../packages/source-ingestion/src/index.js";
import {
  publicationRecordSchema,
  type DigestPublicationPlan,
  type PublicationRecord,
  type RepositoryInventory,
} from "../../../packages/shared-types/src/index.js";

export type DigestMode = "observe" | "draft" | "active";

export interface DigestRunResult {
  logicalDate: string;
  mode: DigestMode;
  publications: PublicationRecord[];
}

interface DigestEnvironment {
  operation?: "daily" | "retry" | "reconcile";
  repository?: string;
  publishOnly?: string[];
  checkpoint?: () => Promise<void>;
  client?: DigestGithubClient;
  inventoryPath: string;
  databaseUrl: string | undefined;
  outputRoot: string;
  mode: DigestMode;
  logicalDate: string;
  timezone: string;
  githubToken: string | undefined;
  githubAppId: string | undefined;
  githubPrivateKey: string | undefined;
  githubInstallationId: string | undefined;
  contactEmail: string | undefined;
  ncbiApiKey: string | undefined;
  requestTimeoutMilliseconds: number;
  maximumResponseBytes: number;
}

export async function runDailyDigest(overrides: Partial<DigestEnvironment> = {}): Promise<DigestRunResult> {
  const env = { ...readEnvironment(), ...overrides };
  const inventory = await loadRepositoryInventory(env.inventoryPath);
  const repositories = inventory.filter((item) => item.daily_digest?.enabled && (!env.repository || env.repository === item.name));
  if (!repositories.length) throw new Error("No matching enabled digest repository.");
  if (env.mode !== "observe" && !env.client && !(env.githubAppId && env.githubPrivateKey &&
    repositories.every(r => r.installation_id || env.githubInstallationId))) throw new Error("Publishing requires GitHub App installation credentials.");
  const store = createDigestStore(env.databaseUrl);
  await store.initialize();
  const clients = new Map<string, DigestGithubClient>();
  const publications: PublicationRecord[] = [];
  try {
    for (const repository of repositories) {
      const installationId = repository.installation_id?.toString() ?? env.githubInstallationId;
      const cacheKey = installationId ?? "token-or-anonymous";
      let client = env.client ?? clients.get(cacheKey);
      if (!client) {
        client = new OctokitGithubClient({
          ...(env.githubToken ? { token: env.githubToken } : {}),
          ...(env.githubAppId ? { appId: env.githubAppId } : {}),
          ...(env.githubPrivateKey ? { privateKey: env.githubPrivateKey } : {}),
          ...(installationId ? { installationId } : {}),
          allowAnonymousReadFallback: env.mode === "observe",
          userAgent: "repository-steward/0.2.0",
        });
        clients.set(cacheKey, client);
      }
      const active = env.mode !== "observe" && (!env.publishOnly || env.publishOnly.includes(repository.name));
      if (env.operation !== "reconcile") {
        const result = await processRepositoryDigest(repository, client, store, { ...env, mode: "observe" });
        publications.push(result);
      }
      if (active) {
        try {
          await advanceQueue(repository, client, store, env);
        } catch (error) {
          // Keep collecting for the other repositories even when GitHub is unavailable.
          const pending = nextPublication(await store.listPublications(2147483647), repository.name);
          if (!pending) throw error;
          await store.savePublication(updateRecord(pending, { state: "failed", error: String(error) }));
        }
      }
      if (env.operation === "reconcile") {
        publications.push(...(await store.listPublications(2147483647)).filter(r => r.repository === repository.name &&
          (r.logical_date === env.logicalDate || ["failed", "queued", "awaiting_review", "auto_merge_enabled"].includes(r.state))));
      }
    }
    for (const [index, item] of publications.entries()) {
      publications[index] = await store.loadPublication(item.publication_key) ?? item;
    }
  } finally {
    await store.close();
  }
  return { logicalDate: env.logicalDate, mode: env.mode, publications };
}

const liveStates = ["published", "awaiting_review", "auto_merge_enabled"];

export function nextPublication(records: PublicationRecord[], repository: string): PublicationRecord | undefined {
  const pending = records.filter(r => r.repository === repository &&
    (liveStates.includes(r.state) || ["queued", "validated", "planned"].includes(r.state) ||
      (r.state === "failed" && (r.pull_request_number || r.branch || r.plan_sha256))));
  return pending.sort((a, b) => Number(Boolean(b.pull_request_number)) - Number(Boolean(a.pull_request_number))
    || a.logical_date.localeCompare(b.logical_date) || a.created_at.localeCompare(b.created_at))[0];
}

async function advanceQueue(repository: RepositoryInventory, client: DigestGithubClient, store: DigestStore, env: DigestEnvironment) {
  const records = await store.listPublications(2147483647);
  const pending = nextPublication(records, repository.name);
  if (!pending) return;
  if (pending.pull_request_number) {
    const result = await reconcilePublication(pending, client, store, repository);
    if (!["merged", "declined"].includes(result.state)) return;
  }
  const remaining = await store.listPublications(2147483647);
  const next = nextPublication(remaining, repository.name);
  if (!next || next.pull_request_number) return;
  if (!repository.daily_digest || next.configuration_sha256 !== digestConfigurationHash(repository.daily_digest)) {
    throw new Error("Queued configuration changed. Restore the configuration before publishing.");
  }
  await processRepositoryDigest(repository, client, store, { ...env, logicalDate: next.logical_date });
}

async function processRepositoryDigest(
  repository: RepositoryInventory,
  client: DigestGithubClient,
  store: DigestStore,
  env: DigestEnvironment,
): Promise<PublicationRecord> {
  const config = repository.daily_digest;
  if (!config?.enabled) throw new Error(`Daily digest is not enabled for ${repository.name}.`);
  const configurationSha256 = digestConfigurationHash(config);
  const publicationKey = makePublicationKey(repository.name, env.logicalDate, configurationSha256);
  const prior = await store.loadPublication(publicationKey);
  if (prior && ["merged", "no_change", "declined", "superseded"].includes(prior.state)) return prior;
  if (env.mode === "observe" && prior && prior.plan_sha256) return prior;
  if (prior?.pull_request_number && ["published", "awaiting_review", "auto_merge_enabled"].includes(prior.state)) {
    return reconcilePublication(prior, client, store, repository);
  }
  const now = new Date().toISOString();
  const baseRecord = publicationRecordSchema.parse({
    ...prior,
    publication_key: publicationKey,
    repository: repository.name,
    logical_date: env.logicalDate,
    configuration_sha256: configurationSha256,
    plan_sha256: prior?.plan_sha256 ?? null,
    state: prior?.state ?? "collected",
    branch: prior?.branch ?? null,
    head_sha: prior?.head_sha ?? null,
    pull_request_number: prior?.pull_request_number ?? null,
    pull_request_url: prior?.pull_request_url ?? null,
    reviewer: config.reviewer,
    item_count: prior?.item_count ?? 0,
    error: null,
    created_at: prior?.created_at ?? now,
    updated_at: now,
  });
  await store.savePublication(baseRecord);

  try {
    const snapshot = await inspectRepositorySnapshot(client, { ...repository, paths_of_interest: [] }, [".github/repository-steward.json"]);
    if (!snapshot.headSha) throw new Error("Default branch has no head commit.");
    const policy = await resolveRepositoryPolicy(repository, snapshot, snapshot.contents[".github/repository-steward.json"]);
    let plan = await store.loadPlan(publicationKey);
    if (!plan) {
      const dailyPath = `${config.publication.target_directory}/${env.logicalDate.slice(0, 4)}/${env.logicalDate}.md`;
      const existingDailyFile = await client.getFileText(...splitRepository(repository.name), dailyPath, snapshot.defaultBranch);
      if (existingDailyFile !== null) {
        const legacyPlan = await loadLegacyManifestPlan(store, repository.name, env.logicalDate, publicationKey, config.publication.target_directory);
        const existingIndex = await client.getFileText(
          ...splitRepository(repository.name),
          `${config.publication.target_directory}/index.md`,
          snapshot.defaultBranch,
        );
        if (!legacyPlan || existingIndex === null) {
          const record = updateRecord(baseRecord, { state: "no_change", error: "Daily digest already exists on the default branch." });
          await store.savePublication(record);
          return record;
        }
        const legacySnapshots = await store.loadSnapshots(legacyPlan.source_snapshot_sha256);
        plan = buildDigestPublicationPlan({
          repository: repository.name,
          logicalDate: env.logicalDate,
          baseSha: snapshot.headSha,
          config,
          snapshots: legacySnapshots,
          decisions: legacyPlan.decisions,
          existingDigest: existingDailyFile,
          existingIndex,
          preserveExistingIndex: true,
          supersedesManifestSchema: 1,
        });
      } else {
        const collected = await collectConfiguredSources(config.sources, {
          logicalDate: env.logicalDate,
          maximumAgeDays: config.selection.maximum_age_days,
          ...(env.contactEmail ? { contactEmail: env.contactEmail } : {}),
          ...(env.ncbiApiKey ? { ncbiApiKey: env.ncbiApiKey } : {}),
          ...(env.githubToken ? { githubToken: env.githubToken } : {}),
          timeoutMilliseconds: env.requestTimeoutMilliseconds,
          maximumResponseBytes: env.maximumResponseBytes,
        });
        await store.saveSnapshots(collected.snapshots);
        const items = collected.snapshots.flatMap((sourceSnapshot) => {
          try {
            return normalizeSnapshot(sourceSnapshot);
          } catch (error) {
            const configuredId = sourceSnapshot.source_id.split(":")[0] ?? sourceSnapshot.source_id;
            const configured = config.sources.find((source) => source.id === configuredId);
            collected.failures.push({
              sourceId: configuredId,
              required: configured?.required ?? true,
              error: `normalization failed: ${error instanceof Error ? error.message : String(error)}`,
            });
            return [];
          }
        });
        await writeSourceEvidence(env.outputRoot, repository.name, env.logicalDate, collected.snapshots, collected.failures);
        const requiredFailures = collected.failures.filter((failure) => failure.required);
        baseRecord.optional_failures = collected.failures.filter(f => !f.required).map(f => f.sourceId);
        if (requiredFailures.length > 0) {
          throw new Error(`Required source collection failed: ${requiredFailures.map((failure) => `${failure.sourceId}: ${failure.error}`).join("; ")}`);
        }
        const decisions = selectDigestItems({
          items,
          config,
          logicalDate: env.logicalDate,
          previouslyPublishedItems: await store.loadPublishedItems(repository.name),
        });
        const existingIndex = await client.getFileText(
          ...splitRepository(repository.name),
          `${config.publication.target_directory}/index.md`,
          snapshot.defaultBranch,
        );
        plan = buildDigestPublicationPlan({
          repository: repository.name,
          logicalDate: env.logicalDate,
          baseSha: snapshot.headSha,
          config,
          snapshots: collected.snapshots,
          decisions,
          existingIndex,
        });
      }
      verifyDigestPlan(plan, config.publication.target_directory);
      assertDigestPlanSafe(plan, config, policy);
      await store.savePlan(publicationKey, plan);
      await writePlanEvidence(env.outputRoot, plan);
    } else {
      if (!prior?.branch && !isManifestCorrection(plan, config.publication.target_directory)) {
        const daily = `${config.publication.target_directory}/${env.logicalDate.slice(0,4)}/${env.logicalDate}.md`;
        if (await client.getFileText(...splitRepository(repository.name), daily, snapshot.headSha) !== null) {
          throw new Error("Daily file appeared while queued. Refusing to overwrite.");
        }
        const snapshots = await store.loadSnapshots(plan.source_snapshot_sha256);
        const decisions = selectDigestItems({
          items: plan.decisions.map(d => d.item), config, logicalDate: env.logicalDate,
          previouslyPublishedItems: await store.loadPublishedItems(repository.name),
        });
        const existingIndex = await client.getFileText(...splitRepository(repository.name),
          `${config.publication.target_directory}/index.md`, snapshot.headSha);
        plan = buildDigestPublicationPlan({ repository: repository.name, logicalDate: env.logicalDate,
          baseSha: snapshot.headSha, config, snapshots, decisions, existingIndex });
        await store.savePlan(publicationKey, plan);
        await writePlanEvidence(env.outputRoot, plan);
      }
      verifyDigestPlan(plan, config.publication.target_directory);
      assertDigestPlanSafe(plan, config, policy);
    }

    const itemCount = plan.decisions.filter((decision) => decision.accepted).length;
    if (itemCount === 0 && !config.publication.publish_no_change) {
      const record = updateRecord(baseRecord, { state: "no_change", plan_sha256: plan.plan_sha256, item_count: 0 });
      await store.savePublication(record);
      return record;
    }
    let record = updateRecord(baseRecord, { state: env.mode === "observe" ? "queued" : "planned",
      collected_at: baseRecord.collected_at ?? new Date().toISOString(), plan_sha256: plan.plan_sha256, item_count: itemCount });
    await store.savePublication(record);
    if (env.mode === "observe") return record;

    const [owner, repo] = splitRepository(repository.name);
    if (env.mode === "active") {
      const readiness = await client.getPublicationReadiness(owner, repo, snapshot.defaultBranch, config.reviewer, digestValidationCheck);
      if (readiness.failures.length > 0) throw new Error(`Publication preflight failed: ${readiness.failures.join("; ")}`);
    }
    const branch = `repository-steward/digest/${env.logicalDate}-${configurationSha256.slice(7, 19)}`;
    record = updateRecord(record, { branch });
    await store.savePublication(record);
    await env.checkpoint?.();
    const pull = await client.createDigestPullRequest({
      owner,
      repo,
      baseBranch: snapshot.defaultBranch,
      expectedBaseSha: plan.base_sha,
      branch,
      files: plan.files,
      title: isManifestCorrection(plan, config.publication.target_directory)
        ? `Compact research manifest for ${env.logicalDate}`
        : itemCount === 0
          ? `Daily research check for ${env.logicalDate} — no qualifying material`
          : `Research updates for ${env.logicalDate}`,
      body: renderPullRequestBody(plan, record.optional_failures ?? []),
      reviewer: config.reviewer,
      mergeMethod: config.publication.merge_method,
      enableAutoMerge: env.mode === "active" && config.publication.auto_merge_after_approval,
      draft: env.mode === "draft",
    });
    record = updateRecord(record, {
      state: pull.autoMergeEnabled ? "auto_merge_enabled" : env.mode === "draft" ? "published" : "awaiting_review",
      branch,
      head_sha: pull.headSha,
      requested_at: new Date().toISOString(),
      pull_request_number: pull.number,
      pull_request_url: pull.url,
    });
    await store.savePublication(record);
    await supersedePriorPublications(store, client, repository, record);
    return record;
  } catch (error) {
    const record = updateRecord((await store.loadPublication(publicationKey)) ?? baseRecord, {
      state: "failed",
      error: error instanceof Error ? error.message : String(error),
    });
    await store.savePublication(record);
    return record;
  }
}

async function reconcilePublication(
  record: PublicationRecord,
  client: DigestGithubClient,
  store: DigestStore,
  repository: RepositoryInventory,
): Promise<PublicationRecord> {
  const pullNumber = record.pull_request_number;
  if (!pullNumber) return record;
  const [owner, repo] = splitRepository(record.repository);
  const pull = await client.getPullRequest(owner, repo, pullNumber);
  if (pull.state === "closed" && !pull.merged) {
    const declined = updateRecord(record, { state: "declined", error: "Pull request was closed without merging." });
    await store.savePublication(declined);
    return declined;
  }
  if (record.head_sha && pull.headSha !== record.head_sha) {
    const failed = updateRecord(record, { state: "failed", error: "Pull request head changed after deterministic validation." });
    await store.savePublication(failed);
    return failed;
  }
  if (!pull.merged && record.state === "failed") {
    const recovered = updateRecord(record, { state: pull.autoMergeEnabled ? "auto_merge_enabled" : "awaiting_review", error: null });
    await store.savePublication(recovered);
    return recovered;
  }
  if (!pull.merged) return record;
  const plan = await store.loadPlan(record.publication_key);
  if (!plan) throw new Error(`Publication plan is missing for ${record.publication_key}.`);
  const config = repository.daily_digest;
  if (!config) throw new Error("Digest configuration is missing during merge reconciliation.");
  for (const [path, expected] of Object.entries(plan.files)) {
    const actual = await client.getFileText(owner, repo, path, pull.mergeSha);
    if (actual === null || createHash("sha256").update(actual).digest("hex") !== createHash("sha256").update(expected).digest("hex")) {
      const failed = updateRecord(record, { state: "failed", error: `Post-merge verification failed for ${path}.` });
      await store.savePublication(failed);
      return failed;
    }
  }
  const merged = updateRecord(record, { state: "merged", error: null });
  await store.savePublication(merged);
  return merged;
}

function updateRecord(record: PublicationRecord, changes: Partial<PublicationRecord>): PublicationRecord {
  return publicationRecordSchema.parse({ ...record, ...changes, updated_at: new Date().toISOString() });
}

async function supersedePriorPublications(
  store: DigestStore,
  client: DigestGithubClient,
  repository: RepositoryInventory,
  replacement: PublicationRecord,
): Promise<void> {
  const replaceableStates: PublicationRecord["state"][] = ["validated", "published", "awaiting_review", "auto_merge_enabled"];
  for (const prior of await store.listPublications(1_000)) {
    if (prior.publication_key === replacement.publication_key
      || prior.repository !== replacement.repository
      || prior.logical_date !== replacement.logical_date
      || !replaceableStates.includes(prior.state)) continue;
    const reconciled = prior.pull_request_number
      ? await reconcilePublication(prior, client, store, repository)
      : prior;
    if (reconciled.state === "merged") continue;
    await store.savePublication(updateRecord(reconciled, {
      state: "superseded",
      error: `Superseded by ${replacement.pull_request_url ?? replacement.publication_key}.`,
    }));
  }
}

async function loadLegacyManifestPlan(
  store: DigestStore,
  repository: string,
  logicalDate: string,
  currentPublicationKey: string,
  targetDirectory: string,
): Promise<DigestPublicationPlan | null> {
  for (const record of await store.listPublications(1_000)) {
    if (record.publication_key === currentPublicationKey
      || record.repository !== repository
      || record.logical_date !== logicalDate) continue;
    const plan = await store.loadPlan(record.publication_key);
    if (!plan) continue;
    const manifest = plan.files[`${targetDirectory}/manifests/${logicalDate}.json`];
    if (!manifest) continue;
    const parsed = JSON.parse(manifest) as { schema_version?: unknown };
    if (parsed.schema_version === 1) return plan;
  }
  return null;
}

function isManifestCorrection(plan: DigestPublicationPlan, targetDirectory: string): boolean {
  const manifest = plan.files[`${targetDirectory}/manifests/${plan.logical_date}.json`];
  if (!manifest) return false;
  const parsed = JSON.parse(manifest) as { supersedes_manifest_schema?: unknown };
  return parsed.supersedes_manifest_schema === 1;
}

function renderPullRequestBody(plan: DigestPublicationPlan, optionalFailures: string[]): string {
  const itemCount = plan.decisions.filter((decision) => decision.accepted).length;
  const manifestCorrection = Object.values(plan.files).some((content) => {
    try {
      return (JSON.parse(content) as { supersedes_manifest_schema?: unknown }).supersedes_manifest_schema === 1;
    } catch {
      return false;
    }
  });
  const lines = [
    "## Repository Steward daily research digest",
    "",
    `- Logical date: \`${plan.logical_date}\``,
    `- Items: ${itemCount}`,
    `- Required sources succeeded. Optional failures: ${optionalFailures.join(", ") || "none"}`,
    `- Base SHA: \`${plan.base_sha}\``,
    `- Plan SHA-256: \`${plan.plan_sha256}\``,
    "",
    ...(manifestCorrection
      ? ["This correction replaces the merged schema-v1 full decision ledger with a compact schema-v2 receipt. The daily Markdown and index are preserved byte-for-byte; complete evidence remains in Repository Steward storage.", ""]
      : []),
    itemCount === 0
      ? "No new item from the available sources met the selection rules. This PR records the completed search and its evidence."
      : "This PR contains deterministic, source-backed metadata only.",
    "",
    "Approving this PR acknowledges the daily check and authorizes GitHub auto-merge after required checks pass.",
    "",
    "Generated by Repository Steward. No LLM was used.",
  ];
  return lines.join("\n");
}

async function writeSourceEvidence(
  root: string,
  repository: string,
  logicalDate: string,
  snapshots: Awaited<ReturnType<typeof collectConfiguredSources>>["snapshots"],
  failures: Awaited<ReturnType<typeof collectConfiguredSources>>["failures"],
): Promise<void> {
  const directory = resolve(root, logicalDate, sanitize(repository), "snapshots");
  await mkdir(directory, { recursive: true });
  const manifest: Array<{ path: string; sha256: string; bytes: number }> = [];
  for (const snapshot of snapshots) {
    const path = `${snapshot.response_sha256.slice(7)}.json`;
    const content = `${JSON.stringify(snapshot, null, 2)}\n`;
    await writeFile(resolve(directory, path), content, "utf8");
    manifest.push({ path, sha256: `sha256:${createHash("sha256").update(content).digest("hex")}`, bytes: Buffer.byteLength(content) });
  }
  const failuresContent = `${JSON.stringify(failures, null, 2)}\n`;
  await writeFile(resolve(directory, "failures.json"), failuresContent, "utf8");
  manifest.push({ path: "failures.json", sha256: `sha256:${createHash("sha256").update(failuresContent).digest("hex")}`, bytes: Buffer.byteLength(failuresContent) });
  manifest.sort((left, right) => left.path.localeCompare(right.path));
  await writeFile(resolve(directory, "artifact-manifest.json"), `${JSON.stringify({ schema_version: 1, files: manifest }, null, 2)}\n`, "utf8");
}

async function writePlanEvidence(root: string, plan: DigestPublicationPlan): Promise<void> {
  const planPath = resolve(root, digestPlanEvidencePath(plan.repository, plan.logical_date, plan.configuration_sha256));
  const directory = dirname(planPath);
  await mkdir(directory, { recursive: true });
  const content = `${JSON.stringify(plan, null, 2)}\n`;
  await writeFile(planPath, content, "utf8");
  await writeFile(resolve(directory, "plan-artifact-manifest.json"), `${JSON.stringify({
    schema_version: 1,
    files: [{ path: "plan.json", sha256: `sha256:${createHash("sha256").update(content).digest("hex")}`, bytes: Buffer.byteLength(content) }],
  }, null, 2)}\n`, "utf8");
}

function splitRepository(repository: string): [string, string] {
  const [owner, repo] = repository.split("/");
  if (!owner || !repo) throw new Error(`Invalid repository name: ${repository}`);
  return [owner, repo];
}

function sanitize(value: string): string { return value.replace(/[^A-Za-z0-9._-]+/g, "-"); }

function readEnvironment(): DigestEnvironment {
  const timezone = process.env.REPOSITORY_STEWARD_DIGEST_TIMEZONE?.trim() || "America/Chicago";
  const mode = parseMode(process.env.REPOSITORY_STEWARD_DIGEST_MODE);
  return {
    inventoryPath: process.env.REPOSITORY_STEWARD_INVENTORY_PATH ?? "examples/hrwatts/repositories.json",
    databaseUrl: optional(process.env.DATABASE_URL),
    outputRoot: process.env.REPOSITORY_STEWARD_DIGEST_EVIDENCE_ROOT ?? "artifacts/digests",
    mode,
    logicalDate: process.env.REPOSITORY_STEWARD_DIGEST_LOGICAL_DATE ?? dateInTimezone(new Date(), timezone),
    timezone,
    githubToken: optional(process.env.GITHUB_TOKEN),
    githubAppId: optional(process.env.GITHUB_APP_ID),
    githubPrivateKey: optional(process.env.GITHUB_PRIVATE_KEY),
    githubInstallationId: optional(process.env.GITHUB_INSTALLATION_ID),
    contactEmail: optional(process.env.REPOSITORY_STEWARD_SOURCE_CONTACT_EMAIL),
    ncbiApiKey: optional(process.env.NCBI_API_KEY),
    requestTimeoutMilliseconds: positiveInteger(process.env.REPOSITORY_STEWARD_SOURCE_TIMEOUT_MS, 30_000),
    maximumResponseBytes: positiveInteger(process.env.REPOSITORY_STEWARD_SOURCE_MAX_BYTES, 5 * 1024 * 1024),
  };
}

export function dateInTimezone(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function parseMode(value: string | undefined): DigestMode {
  const mode = value?.trim() || "observe";
  if (mode !== "observe" && mode !== "draft" && mode !== "active") throw new Error("REPOSITORY_STEWARD_DIGEST_MODE must be observe, draft, or active.");
  return mode;
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error("Digest source limits must be positive integers.");
  return parsed;
}

function optional(value: string | undefined): string | undefined {
  const result = value?.trim();
  return result ? result : undefined;
}

async function main(): Promise<void> {
  const result = await runDailyDigest({ mode: "observe" });
  if (result.publications.some(r => r.state === "failed")) process.exitCode = 1;
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
