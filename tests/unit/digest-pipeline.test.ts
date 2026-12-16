import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { initialDailyOccurrence, nextDailyOccurrence } from "../../apps/daemon-runner/src/index.js";
import { normalizeSnapshot } from "../../packages/content-normalizer/src/index.js";
import { buildDigestPublicationPlan, digestPlanEvidencePath, selectDigestItems, verifyDigestPlan } from "../../packages/digest-renderer/src/index.js";
import { SqliteDigestStore } from "../../packages/digest-store/src/index.js";
import { assertDigestPlanSafe, digestConfigurationHash, makePublicationKey } from "../../packages/publication-planner/src/index.js";
import { assertSafeFeedUrl, collectSourceSnapshots } from "../../packages/source-ingestion/src/index.js";
import {
  dailyDigestConfigSchema,
  publicationRecordSchema,
  rawSourceSnapshotSchema,
  repositoryInventorySchema,
  repositoryPolicySchema,
  type DailyDigestConfig,
  type RawSourceSnapshot,
} from "../../packages/shared-types/src/index.js";
import { test } from "../harness.js";

const fixtureRoot = resolve("tests/fixtures/digest");

function digestConfig(): DailyDigestConfig {
  return dailyDigestConfigSchema.parse({
    enabled: true,
    reviewer: "hrwatts",
    subject: {
      include_phrases: ["sparse regression", "lasso"],
      required_keywords: ["regression"],
      exclude_keywords: ["cryptocurrency"],
      preferred_venues: ["Journal of Reproducible Models"],
    },
    sources: [{ id: "crossref", type: "crossref", query: "lasso", work_types: ["journal-article"], required: true }],
    selection: { maximum_age_days: 7, maximum_items: 10, minimum_score: 8 },
    publication: { target_directory: "research-updates", merge_method: "squash", auto_merge_after_approval: true },
  });
}

async function snapshot(type: RawSourceSnapshot["source_type"], file: string, sourceId: string = type): Promise<RawSourceSnapshot> {
  const body = await readFile(join(fixtureRoot, file), "utf8");
  return rawSourceSnapshotSchema.parse({
    schema_version: 1,
    source_id: sourceId,
    source_type: type,
    canonical_request: `https://example.org/${file}`,
    retrieved_at: "2026-11-24T12:00:00.000Z",
    response_sha256: `sha256:${createHash("sha256").update(body).digest("hex")}`,
    response_body: body,
    next_cursor: null,
  });
}

test("inventory remains backward compatible and validates digest configuration", () => {
  const inventory = repositoryInventorySchema.parse({
    name: "hrwatts/example",
    archetype: "python-library",
    default_branch: "main",
    language_profiles: ["python"],
    paths_of_interest: ["README.md"],
  });
  assert.equal(inventory.daily_digest, undefined);
  assert.equal(digestConfig().publication.publish_no_change, false);
  assert.equal(digestConfig().publication.manifest_format, "compact-v2");
  assert.throws(() => dailyDigestConfigSchema.parse({ ...digestConfig(), publication: { ...digestConfig().publication, target_directory: "../outside" } }), /normalized repository-relative path/);
});

test("zero-item publication is opt-in, deterministic, and evidence-backed", async () => {
  const source = await snapshot("crossref", "crossref.json");
  const baseConfig = digestConfig();
  const selectionConfig = dailyDigestConfigSchema.parse({
    ...baseConfig,
    selection: { ...baseConfig.selection, minimum_score: 100 },
  });
  const decisions = selectDigestItems({
    items: normalizeSnapshot(source),
    config: selectionConfig,
    logicalDate: "2026-11-24",
  });

  const disabled = buildDigestPublicationPlan({
    repository: "hrwatts/example",
    logicalDate: "2026-11-24",
    baseSha: "abc123",
    config: selectionConfig,
    snapshots: [source],
    decisions,
  });
  assert.deepEqual(disabled.files, {});

  const enabledConfig = dailyDigestConfigSchema.parse({
    ...selectionConfig,
    publication: { ...selectionConfig.publication, publish_no_change: true },
  });
  const input = {
    repository: "hrwatts/example",
    logicalDate: "2026-11-24",
    baseSha: "abc123",
    config: enabledConfig,
    snapshots: [source],
    decisions,
    existingIndex: null,
  };
  const left = buildDigestPublicationPlan(input);
  const right = buildDigestPublicationPlan(input);
  assert.deepEqual(left, right);
  assert.match(left.files["research-updates/2026/2026-11-24.md"] ?? "", /No new item met/);
  assert.match(left.files["research-updates/index.md"] ?? "", /0 items/);
  const manifest = left.files["research-updates/manifests/2026-11-24.json"] ?? "";
  assert.ok(manifest.includes(source.response_sha256));
  const parsed = JSON.parse(manifest) as Record<string, unknown>;
  assert.equal(parsed.schema_version, 2);
  assert.equal(parsed.manifest_format, "compact-v2");
  assert.equal("decisions" in parsed, false);
  assert.equal((parsed.selection as { evaluated: number }).evaluated, 1);
  assert.equal(
    (parsed.evidence as { plan_path: string }).plan_path,
    digestPlanEvidencePath("hrwatts/example", "2026-11-24", left.configuration_sha256),
  );
  verifyDigestPlan(left, "research-updates");
});

test("compact manifests stay reviewable when hundreds of candidates are rejected", async () => {
  const source = await snapshot("crossref", "crossref.json");
  const config = dailyDigestConfigSchema.parse({
    ...digestConfig(),
    selection: { ...digestConfig().selection, minimum_score: 100 },
    publication: { ...digestConfig().publication, publish_no_change: true },
  });
  const [decision] = selectDigestItems({ items: normalizeSnapshot(source), config, logicalDate: "2026-11-24" });
  assert.ok(decision);
  const decisions = Array.from({ length: 600 }, (_, index) => ({
    ...decision,
    item: { ...decision.item, stable_id: `doi:example-${index}` },
  }));
  const plan = buildDigestPublicationPlan({
    repository: "hrwatts/example",
    logicalDate: "2026-11-24",
    baseSha: "abc123",
    config,
    snapshots: [source],
    decisions,
  });
  const manifest = plan.files["research-updates/manifests/2026-11-24.json"] ?? "";
  const parsed = JSON.parse(manifest) as {
    selection: { evaluated: number; accepted: number; rejected: number; rejected_by_reason: Record<string, number> };
    accepted_items: unknown[];
  };
  assert.deepEqual(parsed.selection, {
    evaluated: 600,
    accepted: 0,
    rejected: 600,
    rejected_by_reason: { below_minimum_score: 600 },
  });
  assert.deepEqual(parsed.accepted_items, []);
  assert.ok(Buffer.byteLength(manifest) < 10 * 1024, `manifest was ${Buffer.byteLength(manifest)} bytes`);
});

test("manifest correction preserves merged reader-facing files byte-for-byte", async () => {
  const source = await snapshot("crossref", "crossref.json");
  const config = dailyDigestConfigSchema.parse({
    ...digestConfig(),
    publication: { ...digestConfig().publication, publish_no_change: true },
  });
  const decisions = selectDigestItems({ items: normalizeSnapshot(source), config, logicalDate: "2026-11-24" });
  const digest = "# Existing daily digest\n\nPreserve this exact text.\n";
  const index = "# Research updates\n\n- [2026-11-24](./2026/2026-11-24.md) — 1 item\n";
  const plan = buildDigestPublicationPlan({
    repository: "hrwatts/example",
    logicalDate: "2026-11-24",
    baseSha: "new-base",
    config,
    snapshots: [source],
    decisions,
    existingDigest: digest,
    existingIndex: index,
    preserveExistingIndex: true,
    supersedesManifestSchema: 1,
  });
  assert.equal(plan.files["research-updates/2026/2026-11-24.md"], digest);
  assert.equal(plan.files["research-updates/index.md"], index);
  const manifest = JSON.parse(plan.files["research-updates/manifests/2026-11-24.json"] ?? "{}") as {
    schema_version?: number;
    supersedes_manifest_schema?: number;
  };
  assert.equal(manifest.schema_version, 2);
  assert.equal(manifest.supersedes_manifest_schema, 1);
});

test("all supported source snapshots normalize to stable identifiers", async () => {
  const values = [
    ...(normalizeSnapshot(await snapshot("crossref", "crossref.json"))),
    ...(normalizeSnapshot(await snapshot("pubmed", "pubmed.json"))),
    ...(normalizeSnapshot(await snapshot("arxiv", "arxiv.xml"))),
    ...(normalizeSnapshot(await snapshot("feed", "feed.xml"))),
    ...(normalizeSnapshot(await snapshot("github_releases", "github-releases.json", "github:example/tool"))),
  ];
  assert.equal(values.length, 5);
  assert.deepEqual(values.map((item) => item.stable_id), [
    "doi:10.1234/example",
    "doi:10.5678/med",
    "arxiv:2611.12345",
    "url:https://example.org/posts/lasso",
    "url:https://github.com/example/tool/releases/tag/v2.0.0",
  ]);
});

test("selection, rendering, and manifests are deterministic and source-backed", async () => {
  const source = await snapshot("crossref", "crossref.json");
  const items = normalizeSnapshot(source);
  const config = digestConfig();
  const decisions = selectDigestItems({ items, config, logicalDate: "2026-11-24" });
  assert.equal(decisions[0]?.accepted, true);
  assert.equal(decisions[0]?.score, 30);
  const input = {
    repository: "hrwatts/example",
    logicalDate: "2026-11-24",
    baseSha: "abc123",
    config,
    snapshots: [source],
    decisions,
    existingIndex: null,
  };
  const left = buildDigestPublicationPlan(input);
  const right = buildDigestPublicationPlan(input);
  assert.deepEqual(left, right);
  assert.equal(left.plan_sha256, right.plan_sha256);
  assert.match(left.files["research-updates/2026/2026-11-24.md"] ?? "", /Sparse regression/);
  verifyDigestPlan(left, "research-updates");
  const manifest = JSON.parse(left.files["research-updates/manifests/2026-11-24.json"] ?? "{}") as { plan_sha256?: string };
  assert.equal(manifest.plan_sha256, left.plan_sha256);
});

test("selection rejects old, excluded, previously published, and overflow items", async () => {
  const source = await snapshot("crossref", "crossref.json");
  const [item] = normalizeSnapshot(source);
  assert.ok(item);
  const config = dailyDigestConfigSchema.parse({ ...digestConfig(), selection: { maximum_age_days: 7, maximum_items: 1, minimum_score: 8 } });
  const previous = selectDigestItems({ items: [item], config, logicalDate: "2026-11-24", previouslyPublishedIds: new Set([item.stable_id]) });
  assert.equal(previous[0]?.rejection_reason, "already_published");
  const corrected = { ...item, title: `${item.title} corrected`, metadata_sha256: `sha256:${"1".repeat(64)}` };
  const correctionDecision = selectDigestItems({
    items: [corrected],
    config,
    logicalDate: "2026-11-24",
    previouslyPublishedItems: new Map([[item.stable_id, item.metadata_sha256]]),
  })[0];
  assert.equal(correctionDecision?.accepted, true);
  assert.equal(correctionDecision?.relationship?.type, "correction");
  const old = { ...item, stable_id: "doi:old", published_at: "2026-10-01T00:00:00.000Z" };
  assert.equal(selectDigestItems({ items: [old], config, logicalDate: "2026-11-24" })[0]?.rejection_reason, "older_than_maximum_age");
  const excluded = { ...item, stable_id: "doi:excluded", title: "Cryptocurrency sparse regression" };
  assert.match(selectDigestItems({ items: [excluded], config, logicalDate: "2026-11-24" })[0]?.rejection_reason ?? "", /excluded_keyword/);
  const second = { ...item, stable_id: "doi:second", published_at: "2026-11-22T00:00:00.000Z" };
  assert.equal(selectDigestItems({ items: [item, second], config, logicalDate: "2026-11-24" }).filter((decision) => decision.accepted).length, 1);
});

test("feed URL guard rejects non-HTTPS and private destinations", async () => {
  await assert.rejects(assertSafeFeedUrl("http://example.org/feed", async () => ["93.184.216.34"]), /HTTPS/);
  await assert.rejects(assertSafeFeedUrl("https://feed.example/feed", async () => ["127.0.0.1"]), /private/);
  await assert.doesNotReject(assertSafeFeedUrl("https://feed.example/feed", async () => ["93.184.216.34"]));
});

test("source collection archives exact responses without persisting API keys", async () => {
  const fetcher = async (input: string | URL | Request) => {
    const url = String(input);
    const body = url.includes("esearch")
      ? JSON.stringify({ esearchresult: { idlist: ["12345"] } })
      : await readFile(join(fixtureRoot, "pubmed.json"), "utf8");
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  };
  const snapshots = await collectSourceSnapshots(
    { id: "pubmed", type: "pubmed", query: "regression", required: true },
    {
      logicalDate: "2026-11-24",
      maximumAgeDays: 7,
      ncbiApiKey: "secret-key",
      fetch: fetcher as typeof globalThis.fetch,
      now: () => new Date("2026-11-24T12:00:00.000Z"),
    },
  );
  assert.equal(snapshots.length, 2);
  assert.ok(snapshots.every((item) => !item.canonical_request.includes("secret-key")));
  assert.ok(snapshots.every((item) => item.canonical_request.includes("api_key=REDACTED")));
});

test("feed redirects are revalidated before a second request", async () => {
  let requests = 0;
  const fetcher = async () => {
    requests += 1;
    return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/private" } });
  };
  await assert.rejects(collectSourceSnapshots(
    { id: "feed", type: "feed", url: "https://feed.example/source", required: true },
    {
      logicalDate: "2026-11-24",
      maximumAgeDays: 7,
      fetch: fetcher as typeof globalThis.fetch,
      resolveHost: async () => ["93.184.216.34"],
    },
  ), /private/);
  assert.equal(requests, 1);
});

test("Crossref cursor pages are paced and Retry-After is honored", async () => {
  const sleeps: number[] = [];
  let requests = 0;
  const fetcher = async () => {
    requests += 1;
    if (requests === 1) {
      return new Response(null, {
        status: 429,
        headers: { "retry-after": "2", "content-type": "application/json" },
      });
    }
    const nextCursor = requests === 2 ? "next" : "next";
    return new Response(JSON.stringify({ message: { "next-cursor": nextCursor, items: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const snapshots = await collectSourceSnapshots(
    { id: "crossref", type: "crossref", query: "lasso", work_types: ["journal-article"], required: true },
    {
      logicalDate: "2026-11-24",
      maximumAgeDays: 7,
      maximumPages: 2,
      fetch: fetcher as typeof globalThis.fetch,
      sleep: async (milliseconds) => { sleeps.push(milliseconds); },
      now: () => new Date("2026-11-24T12:00:00.000Z"),
    },
  );
  assert.equal(snapshots.length, 2);
  assert.equal(requests, 3);
  assert.deepEqual(sleeps, [2_000, 1_100]);
});

test("digest store deduplicates publications, item history, and webhook deliveries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "repository-steward-digest-"));
  const store = new SqliteDigestStore(join(directory, "state.db"));
  try {
    await store.initialize();
    const source = await snapshot("crossref", "crossref.json");
    const config = digestConfig();
    const decisions = selectDigestItems({ items: normalizeSnapshot(source), config, logicalDate: "2026-11-24" });
    const plan = buildDigestPublicationPlan({ repository: "hrwatts/example", logicalDate: "2026-11-24", baseSha: "abc", config, snapshots: [source], decisions });
    const key = makePublicationKey(plan.repository, plan.logical_date, digestConfigurationHash(config));
    const record = publicationRecordSchema.parse({
      publication_key: key, repository: plan.repository, logical_date: plan.logical_date,
      configuration_sha256: digestConfigurationHash(config), plan_sha256: plan.plan_sha256,
      state: "merged", branch: "repository-steward/digest/2026-11-24", head_sha: "def",
      pull_request_number: 1, pull_request_url: "https://github.com/hrwatts/example/pull/1",
      reviewer: "hrwatts", item_count: 1, error: null,
      created_at: "2026-11-24T12:00:00.000Z", updated_at: "2026-11-24T12:01:00.000Z",
    });
    await store.saveSnapshots([source]);
    assert.deepEqual(await store.loadSnapshots([source.response_sha256]), [source]);
    await store.savePlan(key, plan);
    await store.savePublication(record);
    assert.equal((await store.loadPublishedItemIds(plan.repository)).size, 1);
    assert.equal(await store.recordWebhookDelivery("delivery-1", "pull_request", { action: "closed" }), true);
    assert.equal(await store.recordWebhookDelivery("delivery-1", "pull_request", { action: "closed" }), false);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("publication safety rejects configured protected paths", async () => {
  const source = await snapshot("crossref", "crossref.json");
  const config = digestConfig();
  const decisions = selectDigestItems({ items: normalizeSnapshot(source), config, logicalDate: "2026-11-24" });
  const plan = buildDigestPublicationPlan({ repository: "hrwatts/example", logicalDate: "2026-11-24", baseSha: "abc", config, snapshots: [source], decisions });
  const policy = repositoryPolicySchema.parse({
    schema_version: 1,
    repository: { importance: "normal", language_profiles: ["python"], scan_frequency: "daily", timezone: "America/Chicago" },
    review: { reviewer: "hrwatts", require_human_review: true, allow_native_github_review: true, dismiss_approval_on_new_commit: true },
    attention: { minimum_days_between_low_risk_prs: 7, maximum_open_maintenance_prs: 1, group_compatible_changes: true },
    repairs: {}, protected_paths: ["research-updates/**"], protected_change_classes: [],
    validation: { required: ["idempotence"], optional: [] },
  });
  assert.throws(() => assertDigestPlanSafe(plan, config, policy), /protected/);
});

test("daily scheduler computes 06:30 Central across daylight-saving boundaries", () => {
  assert.equal(nextDailyOccurrence(new Date("2026-03-08T11:00:00.000Z"), "America/Chicago", { hour: 6, minute: 30 }).toISOString(), "2026-03-08T11:30:00.000Z");
  assert.equal(nextDailyOccurrence(new Date("2026-11-01T12:00:00.000Z"), "America/Chicago", { hour: 6, minute: 30 }).toISOString(), "2026-11-01T12:30:00.000Z");
  assert.equal(initialDailyOccurrence(new Date("2026-11-24T15:00:00.000Z"), "America/Chicago", { hour: 6, minute: 30 }).toISOString(), "2026-11-24T15:00:00.000Z");
});
