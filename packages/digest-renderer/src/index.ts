import { createHash } from "node:crypto";

import {
  digestPublicationPlanSchema,
  selectionDecisionSchema,
  type DailyDigestConfig,
  type DigestPublicationPlan,
  type NormalizedContentItem,
  type RawSourceSnapshot,
  type SelectionDecision,
} from "../../shared-types/src/index.js";

export function selectDigestItems(input: {
  items: NormalizedContentItem[];
  config: DailyDigestConfig;
  logicalDate: string;
  previouslyPublishedIds?: Set<string>;
  previouslyPublishedItems?: Map<string, string>;
}): SelectionDecision[] {
  const cutoff = new Date(`${input.logicalDate}T23:59:59.999Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - input.config.selection.maximum_age_days);
  const end = new Date(`${input.logicalDate}T23:59:59.999Z`);
  const seen = new Set<string>();
  const decisions = input.items.map((item) => {
    const searchableTitle = comparable(item.title);
    const searchableAbstract = comparable(item.abstract ?? "");
    const searchableVenue = comparable(item.venue ?? "");
    const reasons: string[] = [];
    const matchedTerms = new Set<string>();
    let score = 0;
    let rejectionReason: string | null = null;
    let relationship: SelectionDecision["relationship"] = null;

    if (seen.has(item.stable_id)) rejectionReason = "duplicate_identifier";
    seen.add(item.stable_id);
    const priorMetadata = input.previouslyPublishedItems?.get(item.stable_id);
    if (!rejectionReason && (input.previouslyPublishedIds?.has(item.stable_id) || priorMetadata)) {
      if (priorMetadata && priorMetadata !== item.metadata_sha256) {
        relationship = { type: "correction", stable_id: item.stable_id, prior_metadata_sha256: priorMetadata };
        reasons.push(`corrected metadata for ${item.stable_id}`);
      } else {
        rejectionReason = "already_published";
      }
    }
    const publishedAt = new Date(item.published_at);
    if (!rejectionReason && publishedAt < cutoff) rejectionReason = "older_than_maximum_age";
    if (!rejectionReason && publishedAt > end) rejectionReason = "published_after_logical_date";

    for (const excluded of input.config.subject.exclude_keywords) {
      const term = comparable(excluded);
      if (searchableTitle.includes(term) || searchableAbstract.includes(term)) {
        rejectionReason ??= `excluded_keyword:${excluded}`;
      }
    }
    for (const phrase of input.config.subject.include_phrases) {
      if (searchableTitle.includes(comparable(phrase))) {
        score += 10;
        matchedTerms.add(phrase);
        reasons.push(`exact phrase in title: ${phrase} (+10)`);
      }
    }
    for (const keyword of input.config.subject.required_keywords) {
      const term = comparable(keyword);
      if (searchableTitle.includes(term)) {
        score += 5;
        matchedTerms.add(keyword);
        reasons.push(`required keyword in title: ${keyword} (+5)`);
      }
      if (searchableAbstract.includes(term)) {
        score += 2;
        matchedTerms.add(keyword);
        reasons.push(`required keyword in abstract: ${keyword} (+2)`);
      }
    }
    for (const venue of input.config.subject.preferred_venues) {
      if (searchableVenue === comparable(venue)) {
        score += 3;
        reasons.push(`preferred venue: ${venue} (+3)`);
      }
    }
    if (!rejectionReason && score < input.config.selection.minimum_score) rejectionReason = "below_minimum_score";
    return selectionDecisionSchema.parse({
      item,
      accepted: rejectionReason === null,
      score,
      matched_terms: [...matchedTerms].sort((left, right) => comparable(left).localeCompare(comparable(right))),
      reasons,
      rejection_reason: rejectionReason,
      relationship,
    });
  });

  const accepted = decisions
    .filter((decision) => decision.accepted)
    .sort(compareDecisions)
    .slice(0, input.config.selection.maximum_items);
  const acceptedIds = new Set(accepted.map((decision) => decision.item.stable_id));
  return decisions
    .map((decision) => decision.accepted && !acceptedIds.has(decision.item.stable_id)
      ? selectionDecisionSchema.parse({ ...decision, accepted: false, rejection_reason: "maximum_items_exceeded" })
      : decision)
    .sort((left, right) => left.item.stable_id.localeCompare(right.item.stable_id));
}

export function buildDigestPublicationPlan(input: {
  repository: string;
  logicalDate: string;
  baseSha: string;
  config: DailyDigestConfig;
  snapshots: RawSourceSnapshot[];
  decisions: SelectionDecision[];
  existingIndex?: string | null;
  existingDigest?: string;
  preserveExistingIndex?: boolean;
  supersedesManifestSchema?: number;
}): DigestPublicationPlan {
  const accepted = input.decisions.filter((decision) => decision.accepted).sort(compareDecisions);
  const configurationSha256 = sha256(canonicalJson(input.config));
  const sourceSnapshotSha256 = [...new Set(input.snapshots.map((snapshot) => snapshot.response_sha256))].sort();
  const files: Record<string, string> = {};
  const target = input.config.publication.target_directory;
  if (accepted.length > 0 || input.config.publication.publish_no_change) {
    const year = input.logicalDate.slice(0, 4);
    const digestPath = `${target}/${year}/${input.logicalDate}.md`;
    const manifestPath = `${target}/manifests/${input.logicalDate}.json`;
    files[digestPath] = input.existingDigest ?? renderDigest(input.repository, input.logicalDate, accepted);
    files[`${target}/index.md`] = input.preserveExistingIndex && input.existingIndex !== null && input.existingIndex !== undefined
      ? input.existingIndex
      : renderIndex(input.existingIndex ?? null, input.logicalDate, digestPath.slice(target.length + 1), accepted.length);
    const planSeed = {
      schema_version: 1,
      repository: input.repository,
      logical_date: input.logicalDate,
      base_sha: input.baseSha,
      configuration_sha256: configurationSha256,
      source_snapshot_sha256: sourceSnapshotSha256,
      decisions: input.decisions,
      files,
    };
    const planSha256 = sha256(canonicalJson(planSeed));
    files[manifestPath] = renderCompactManifest(input, accepted, configurationSha256, planSha256, files);
    return digestPublicationPlanSchema.parse({ ...planSeed, files, plan_sha256: planSha256 });
  }

  const planSeed = {
    schema_version: 1 as const,
    repository: input.repository,
    logical_date: input.logicalDate,
    base_sha: input.baseSha,
    configuration_sha256: configurationSha256,
    source_snapshot_sha256: sourceSnapshotSha256,
    decisions: input.decisions,
    files,
  };
  return digestPublicationPlanSchema.parse({ ...planSeed, plan_sha256: sha256(canonicalJson(planSeed)) });
}

export function digestPlanEvidencePath(repository: string, logicalDate: string, configurationSha256: string): string {
  const repositoryKey = repository.replace(/[^A-Za-z0-9._-]+/g, "-");
  return `${logicalDate}/${repositoryKey}/plans/${configurationSha256.slice(7)}/plan.json`;
}

function renderCompactManifest(
  input: {
    repository: string;
    logicalDate: string;
    baseSha: string;
    config: DailyDigestConfig;
    snapshots: RawSourceSnapshot[];
    decisions: SelectionDecision[];
    supersedesManifestSchema?: number;
  },
  accepted: SelectionDecision[],
  configurationSha256: string,
  planSha256: string,
  files: Record<string, string>,
): string {
  const rejectionCounts = new Map<string, number>();
  for (const decision of input.decisions) {
    if (decision.accepted) continue;
    const reason = decision.rejection_reason ?? "not_selected";
    rejectionCounts.set(reason, (rejectionCounts.get(reason) ?? 0) + 1);
  }
  const rejectedByReason = Object.fromEntries(
    [...rejectionCounts.entries()].sort(([left], [right]) => left.localeCompare(right)),
  );
  const snapshots = [...input.snapshots]
    .sort((left, right) => left.source_id.localeCompare(right.source_id)
      || left.retrieved_at.localeCompare(right.retrieved_at)
      || left.response_sha256.localeCompare(right.response_sha256))
    .map((snapshot) => ({
      source_id: snapshot.source_id,
      source_type: snapshot.source_type,
      retrieved_at: snapshot.retrieved_at,
      request_sha256: sha256(snapshot.canonical_request),
      response_sha256: snapshot.response_sha256,
      response_bytes: Buffer.byteLength(snapshot.response_body),
    }));
  const evidencePlanPath = digestPlanEvidencePath(input.repository, input.logicalDate, configurationSha256);
  return `${JSON.stringify({
    schema_version: 2,
    manifest_format: input.config.publication.manifest_format,
    repository: input.repository,
    logical_date: input.logicalDate,
    result: accepted.length === 0 ? "no_qualifying_material" : "qualifying_material",
    generator: { name: "repository-steward", version: "0.3.0" },
    base_sha: input.baseSha,
    configuration_sha256: configurationSha256,
    plan_sha256: planSha256,
    ...(input.supersedesManifestSchema === undefined ? {} : { supersedes_manifest_schema: input.supersedesManifestSchema }),
    files: Object.entries(files).sort(([left], [right]) => left.localeCompare(right)).map(([path, content]) => ({
      path,
      sha256: sha256(content),
      bytes: Buffer.byteLength(content),
    })),
    sources: snapshots,
    selection: {
      evaluated: input.decisions.length,
      accepted: accepted.length,
      rejected: input.decisions.length - accepted.length,
      rejected_by_reason: rejectedByReason,
    },
    accepted_items: accepted.map((decision) => ({
      stable_id: decision.item.stable_id,
      source_id: decision.item.source_id,
      title: decision.item.title,
      published_at: decision.item.published_at,
      identifiers: decision.item.identifiers,
      url: decision.item.url,
      score: decision.score,
      matched_terms: decision.matched_terms,
      snapshot_sha256: decision.item.snapshot_sha256,
      metadata_sha256: decision.item.metadata_sha256,
      relationship: decision.relationship,
    })),
    evidence: {
      store: "repository-steward",
      plan_path: evidencePlanPath,
      snapshots_path: `${input.logicalDate}/${input.repository.replace(/[^A-Za-z0-9._-]+/g, "-")}/snapshots`,
      retained_snapshots: snapshots.length,
      retained_decisions: input.decisions.length,
      content_sha256: planSha256,
    },
  }, null, 2)}\n`;
}

export function verifyDigestPlan(plan: DigestPublicationPlan, targetDirectory: string): void {
  const prefix = `${targetDirectory}/`;
  for (const [path, content] of Object.entries(plan.files)) {
    if (!path.startsWith(prefix) || path.includes("..") || path.startsWith("/")) {
      throw new Error(`Digest plan attempted to write outside ${targetDirectory}: ${path}`);
    }
    if (!content.endsWith("\n")) throw new Error(`Generated file must end with a newline: ${path}`);
  }
  const manifest = plan.files[`${targetDirectory}/manifests/${plan.logical_date}.json`];
  if (Object.keys(plan.files).length > 0 && !manifest) throw new Error("Digest manifest is missing.");
  if (manifest) {
    const parsed = JSON.parse(manifest) as { plan_sha256?: unknown };
    if (parsed.plan_sha256 !== plan.plan_sha256) throw new Error("Digest manifest plan hash does not match the plan.");
    const { plan_sha256, files, ...seed } = plan;
    const content = { ...files };
    delete content[`${targetDirectory}/manifests/${plan.logical_date}.json`];
    if (sha256(canonicalJson({ ...seed, files: content })) !== plan_sha256)
      throw new Error("Digest plan content hash differs from its recorded evidence.");
  }
}

function renderDigest(repository: string, logicalDate: string, accepted: SelectionDecision[]): string {
  const lines = [`# Research updates for ${escapeMarkdown(repository)} — ${logicalDate}`, ""];
  if (accepted.length === 0) {
    lines.push(
      "Repository Steward checked the configured sources deterministically. No new item met the configured selection rules.",
      "",
      "This zero-item result records completion of the daily source check; the compact manifest contains source snapshot hashes and aggregate selection decisions.",
      "",
    );
  } else {
    lines.push(`Selected deterministically from configured sources. Items: ${accepted.length}.`, "");
  }
  for (const decision of accepted) {
    const item = decision.item;
    lines.push(`## ${escapeMarkdown(item.title)}`, "");
    lines.push(`- Authors: ${item.authors.length > 0 ? item.authors.map(escapeMarkdown).join(", ") : "Not supplied"}`);
    lines.push(`- Published: ${item.published_at.slice(0, 10)}`);
    lines.push(`- Source: ${escapeMarkdown(item.venue ?? item.source_type)}`);
    if (item.identifiers.doi) lines.push(`- DOI: [${escapeMarkdown(item.identifiers.doi)}](<${item.url}>)`);
    else if (item.identifiers.pmid) lines.push(`- PMID: [${escapeMarkdown(item.identifiers.pmid)}](<${item.url}>)`);
    else if (item.identifiers.arxiv) lines.push(`- arXiv: [${escapeMarkdown(item.identifiers.arxiv)}](<${item.url}>)`);
    else lines.push(`- Link: <${item.url}>`);
    lines.push(`- Matched terms: ${decision.matched_terms.map((term) => `\`${escapeCode(term)}\``).join(", ") || "none"}`);
    lines.push(`- Score: ${decision.score}`);
    lines.push(`- Source record SHA-256: \`${item.snapshot_sha256}\``, "");
    if (decision.relationship) {
      lines.splice(lines.length - 1, 0, `- Relationship: corrected metadata for \`${escapeCode(decision.relationship.stable_id)}\``);
    }
  }
  return `${lines.join("\n").trim()}\n`;
}

function renderIndex(existing: string | null, logicalDate: string, relativePath: string, itemCount: number): string {
  const entry = `- [${logicalDate}](./${relativePath}) — ${itemCount} item${itemCount === 1 ? "" : "s"}`;
  const existingEntries = (existing ?? "").split(/\r?\n/).filter((line) => /^- \[\d{4}-\d{2}-\d{2}\]\(/.test(line) && !line.startsWith(`- [${logicalDate}]`));
  return ["# Research updates", "", entry, ...existingEntries].join("\n").trim() + "\n";
}

function compareDecisions(left: SelectionDecision, right: SelectionDecision): number {
  return right.score - left.score || right.item.published_at.localeCompare(left.item.published_at) || left.item.stable_id.localeCompare(right.item.stable_id);
}

function comparable(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function escapeMarkdown(value: string): string {
  return value.replace(/[\\`*_[\]{}()#+.!|>-]/g, "\\$&");
}

function escapeCode(value: string): string {
  return value.replace(/`/g, "\\`");
}

function sha256(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
