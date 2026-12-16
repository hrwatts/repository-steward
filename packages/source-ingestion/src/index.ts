import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP as netIsIp } from "node:net";

import {
  rawSourceSnapshotSchema,
  type RawSourceSnapshot,
  type SourceDefinition,
} from "../../shared-types/src/index.js";

export interface SourceCollectionOptions {
  logicalDate: string;
  maximumAgeDays: number;
  contactEmail?: string;
  ncbiApiKey?: string;
  githubToken?: string;
  timeoutMilliseconds?: number;
  maximumResponseBytes?: number;
  maximumPages?: number;
  fetch?: typeof globalThis.fetch;
  resolveHost?: (hostname: string) => Promise<string[]>;
  now?: () => Date;
  sleep?: (milliseconds: number) => Promise<void>;
}

const defaultMaximumResponseBytes = 5 * 1024 * 1024;
const crossrefMinimumRequestIntervalMilliseconds = 1_100;

export async function collectSourceSnapshots(
  source: SourceDefinition,
  options: SourceCollectionOptions,
): Promise<RawSourceSnapshot[]> {
  switch (source.type) {
    case "feed":
      await assertSafeFeedUrl(source.url, options.resolveHost);
      return [await fetchSnapshot(source.id, source.type, source.url, options)];
    case "crossref":
      return collectCrossref(source, options);
    case "pubmed":
      return collectPubmed(source, options);
    case "arxiv":
      return [await fetchSnapshot(source.id, source.type, arxivUrl(source.query), options)];
    case "github_releases":
      return Promise.all(
        source.repositories.map((repository) =>
          fetchSnapshot(
            `${source.id}:${repository}`,
            source.type,
            `https://api.github.com/repos/${encodeRepository(repository)}/releases?per_page=100`,
            options,
            options.githubToken ? { authorization: `Bearer ${options.githubToken}` } : {},
          ),
        ),
      );
  }
}

export async function collectConfiguredSources(
  sources: SourceDefinition[],
  options: SourceCollectionOptions,
  concurrency = 3,
): Promise<{ snapshots: RawSourceSnapshot[]; failures: Array<{ sourceId: string; required: boolean; error: string }> }> {
  const snapshots: RawSourceSnapshot[] = [];
  const failures: Array<{ sourceId: string; required: boolean; error: string }> = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, sources.length)) }, async () => {
    while (cursor < sources.length) {
      const index = cursor;
      cursor += 1;
      const source = sources[index];
      if (!source) continue;
      try {
        snapshots.push(...(await collectSourceSnapshots(source, options)));
      } catch (error) {
        failures.push({
          sourceId: source.id,
          required: source.required,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
  await Promise.all(workers);
  snapshots.sort((left, right) => left.source_id.localeCompare(right.source_id) || left.canonical_request.localeCompare(right.canonical_request));
  failures.sort((left, right) => left.sourceId.localeCompare(right.sourceId));
  return { snapshots, failures };
}

export async function assertSafeFeedUrl(
  value: string,
  resolver: ((hostname: string) => Promise<string[]>) | undefined = defaultResolveHost,
): Promise<void> {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("Feed URLs must use HTTPS.");
  if (url.username || url.password) throw new Error("Feed URLs must not contain credentials.");
  const hostname = url.hostname.toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost")) throw new Error("Local feed hosts are not allowed.");
  const addresses = netIsIp(hostname) ? [hostname] : await resolver(hostname);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new Error("Feed URL resolves to a private, loopback, or link-local address.");
  }
}

async function collectCrossref(
  source: Extract<SourceDefinition, { type: "crossref" }>,
  options: SourceCollectionOptions,
): Promise<RawSourceSnapshot[]> {
  const snapshots: RawSourceSnapshot[] = [];
  let cursor = "*";
  const maximumPages = options.maximumPages ?? 5;
  for (let page = 0; page < maximumPages; page += 1) {
    if (page > 0) {
      await (options.sleep ?? delay)(crossrefMinimumRequestIntervalMilliseconds);
    }
    const url = crossrefUrl(source, options, cursor);
    const snapshot = await fetchSnapshot(source.id, source.type, url, options);
    snapshots.push(snapshot);
    const nextCursor = parseCrossrefCursor(snapshot.response_body);
    snapshot.next_cursor = nextCursor;
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }
  return snapshots;
}

async function collectPubmed(
  source: Extract<SourceDefinition, { type: "pubmed" }>,
  options: SourceCollectionOptions,
): Promise<RawSourceSnapshot[]> {
  const searchUrl = new URL("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi");
  searchUrl.searchParams.set("db", "pubmed");
  searchUrl.searchParams.set("retmode", "json");
  searchUrl.searchParams.set("retmax", "100");
  searchUrl.searchParams.set("sort", "pub date");
  searchUrl.searchParams.set("term", source.query);
  if (options.contactEmail) searchUrl.searchParams.set("email", options.contactEmail);
  if (options.ncbiApiKey) searchUrl.searchParams.set("api_key", options.ncbiApiKey);
  const search = await fetchSnapshot(`${source.id}:search`, source.type, searchUrl.toString(), options);
  const ids = parsePubmedIds(search.response_body);
  if (ids.length === 0) return [search];

  const summaryUrl = new URL("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi");
  summaryUrl.searchParams.set("db", "pubmed");
  summaryUrl.searchParams.set("retmode", "json");
  summaryUrl.searchParams.set("id", ids.join(","));
  if (options.contactEmail) summaryUrl.searchParams.set("email", options.contactEmail);
  if (options.ncbiApiKey) summaryUrl.searchParams.set("api_key", options.ncbiApiKey);
  return [search, await fetchSnapshot(source.id, source.type, summaryUrl.toString(), options)];
}

async function fetchSnapshot(
  sourceId: string,
  sourceType: RawSourceSnapshot["source_type"],
  canonicalRequest: string,
  options: SourceCollectionOptions,
  extraHeaders: Record<string, string> = {},
): Promise<RawSourceSnapshot> {
  const fetcher = options.fetch ?? globalThis.fetch;
  const maximumBytes = options.maximumResponseBytes ?? defaultMaximumResponseBytes;
  let url = canonicalRequest;
  for (let redirect = 0; redirect < 6; redirect += 1) {
    if (sourceType === "feed") await assertSafeFeedUrl(url, options.resolveHost);
    const response = await fetchWithRetries(fetcher, url, {
      headers: {
        accept: sourceType === "feed" || sourceType === "arxiv" ? "application/atom+xml, application/rss+xml, application/xml, text/xml" : "application/json",
        "user-agent": `repository-steward/0.2.0${options.contactEmail ? ` (${options.contactEmail})` : ""}`,
        ...extraHeaders,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMilliseconds ?? 30_000),
    }, options.sleep ?? delay, options.now ?? (() => new Date()));
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error(`Source ${sourceId} returned a redirect without a location.`);
      const next = new URL(location, url);
      if (sourceType !== "feed" && next.origin !== new URL(url).origin)
        throw new Error("Unexpected API redirect origin.");
      url = next.toString();
      continue;
    }
    if (!response.ok) throw new Error(`Source ${sourceId} returned HTTP ${response.status}.`);
    const contentType = response.headers.get("content-type")?.toLowerCase();
    const expectsXml = sourceType === "feed" || sourceType === "arxiv";
    if (contentType && expectsXml && !contentType.includes("xml")) {
      throw new Error(`Source ${sourceId} returned an unexpected content type: ${contentType}.`);
    }
    if (contentType && !expectsXml && !contentType.includes("json")) {
      throw new Error(`Source ${sourceId} returned an unexpected content type: ${contentType}.`);
    }
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
      throw new Error(`Source ${sourceId} exceeds the maximum response size.`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maximumBytes) throw new Error(`Source ${sourceId} exceeds the maximum response size.`);
    const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return rawSourceSnapshotSchema.parse({
      schema_version: 1,
      source_id: sourceId,
      source_type: sourceType,
      canonical_request: redactRequestUrl(url),
      retrieved_at: (options.now ?? (() => new Date()))().toISOString(),
      response_sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      response_body: body,
      next_cursor: null,
    });
  }
  throw new Error(`Source ${sourceId} exceeded the redirect limit.`);
}

function redactRequestUrl(value: string): string {
  const url = new URL(value);
  for (const key of ["api_key", "access_token", "token", "key"]) {
    if (url.searchParams.has(key)) url.searchParams.set(key, "REDACTED");
  }
  return url.toString();
}

async function fetchWithRetries(
  fetcher: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  sleep: (milliseconds: number) => Promise<void>,
  now: () => Date,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetcher(url, init);
      if (![429, 500, 502, 503, 504].includes(response.status) || attempt === 2) return response;
      const retryAfter = parseRetryAfterMilliseconds(response.headers.get("retry-after"), now());
      await response.body?.cancel();
      await sleep(Math.min(retryAfter ?? 500 * 2 ** attempt, 30_000));
    } catch (error) {
      lastError = error;
      if (attempt === 2) throw error;
      await sleep(500 * 2 ** attempt);
    }
  }
  throw lastError;
}

function parseRetryAfterMilliseconds(value: string | null, now: Date): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return null;
  return Math.max(0, date - now.getTime());
}

function crossrefUrl(
  source: Extract<SourceDefinition, { type: "crossref" }>,
  options: SourceCollectionOptions,
  cursor: string,
): string {
  const from = new Date(`${options.logicalDate}T00:00:00.000Z`);
  from.setUTCDate(from.getUTCDate() - options.maximumAgeDays);
  const url = new URL("https://api.crossref.org/works");
  url.searchParams.set("query.bibliographic", source.query);
  url.searchParams.set("filter", [
    `from-index-date:${from.toISOString().slice(0, 10)}`,
    ...source.work_types.map((type) => `type:${type}`),
  ].join(","));
  url.searchParams.set("rows", "100");
  url.searchParams.set("cursor", cursor);
  if (options.contactEmail) url.searchParams.set("mailto", options.contactEmail);
  return url.toString();
}

function arxivUrl(query: string): string {
  const url = new URL("https://export.arxiv.org/api/query");
  url.searchParams.set("search_query", query);
  url.searchParams.set("start", "0");
  url.searchParams.set("max_results", "100");
  url.searchParams.set("sortBy", "submittedDate");
  url.searchParams.set("sortOrder", "descending");
  return url.toString();
}

function parseCrossrefCursor(body: string): string | null {
  try {
    const value = JSON.parse(body) as { message?: { "next-cursor"?: unknown } };
    return typeof value.message?.["next-cursor"] === "string" ? value.message["next-cursor"] : null;
  } catch {
    throw new Error("Crossref returned invalid JSON.");
  }
}

function parsePubmedIds(body: string): string[] {
  try {
    const value = JSON.parse(body) as { esearchresult?: { idlist?: unknown } };
    return Array.isArray(value.esearchresult?.idlist)
      ? value.esearchresult.idlist.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    throw new Error("PubMed returned invalid search JSON.");
  }
}

function encodeRepository(repository: string): string {
  return repository.split("/").map(encodeURIComponent).join("/");
}

async function defaultResolveHost(hostname: string): Promise<string[]> {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => entry.address);
}

function isPrivateAddress(address: string): boolean {
  if (netIsIp(address) === 4) {
    const parts = address.split(".").map(Number);
    const first = parts[0] ?? 0;
    const second = parts[1] ?? 0;
    return first === 10 || first === 127 || first === 0 || (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168) ||
      (first === 100 && second >= 64 && second <= 127) || first >= 224;
  }
  if (netIsIp(address) === 6) {
    const normalized = address.toLowerCase();
    return normalized === "::" || normalized === "::1" || normalized.startsWith("fc") ||
      normalized.startsWith("fd") || /^fe[89ab]/.test(normalized) || normalized.startsWith("ff");
  }
  return true;
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}
