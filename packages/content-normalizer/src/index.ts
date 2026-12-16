import { createHash } from "node:crypto";

import {
  normalizedContentItemSchema,
  type NormalizedContentItem,
  type RawSourceSnapshot,
} from "../../shared-types/src/index.js";

type Candidate = Omit<NormalizedContentItem, "stable_id" | "snapshot_sha256" | "metadata_sha256">;

export function normalizeSourceSnapshots(snapshots: RawSourceSnapshot[]): NormalizedContentItem[] {
  const items = snapshots.flatMap((snapshot) => normalizeSnapshot(snapshot));
  return items
    .sort((left, right) => left.stable_id.localeCompare(right.stable_id) || left.source_id.localeCompare(right.source_id))
    .filter((item, index, all) => index === 0 || all[index - 1]?.stable_id !== item.stable_id);
}

export function normalizeSnapshot(snapshot: RawSourceSnapshot): NormalizedContentItem[] {
  const candidates = (() => {
    switch (snapshot.source_type) {
      case "feed": return parseFeed(snapshot.response_body, snapshot.source_id);
      case "crossref": return parseCrossref(snapshot.response_body, snapshot.source_id);
      case "pubmed": return snapshot.source_id.endsWith(":search") ? [] : parsePubmed(snapshot.response_body, snapshot.source_id);
      case "arxiv": return parseArxiv(snapshot.response_body, snapshot.source_id);
      case "github_releases": return parseGithubReleases(snapshot.response_body, snapshot.source_id);
    }
  })();

  return candidates.flatMap((candidate) => {
    try {
      const normalized = normalizeCandidate(candidate, snapshot.response_sha256);
      return [normalizedContentItemSchema.parse(normalized)];
    } catch {
      return [];
    }
  });
}

function normalizeCandidate(candidate: Candidate, snapshotSha256: string): NormalizedContentItem {
  const identifiers = {
    doi: normalizeDoi(candidate.identifiers.doi),
    pmid: normalizeIdentifier(candidate.identifiers.pmid),
    arxiv: normalizeArxiv(candidate.identifiers.arxiv),
  };
  const url = canonicalizeUrl(candidate.url, identifiers);
  const stableId = identifiers.doi
    ? `doi:${identifiers.doi}`
    : identifiers.pmid
      ? `pmid:${identifiers.pmid}`
      : identifiers.arxiv
        ? `arxiv:${identifiers.arxiv}`
        : url
          ? `url:${url}`
          : `sha256:${createHash("sha256").update(stableMetadata(candidate)).digest("hex")}`;
  const normalized = {
    ...candidate,
    stable_id: stableId,
    title: normalizeText(candidate.title),
    authors: candidate.authors.map(normalizeText).filter(Boolean),
    venue: candidate.venue ? normalizeText(candidate.venue) : null,
    abstract: candidate.abstract ? normalizeText(candidate.abstract) : null,
    published_at: normalizeDate(candidate.published_at),
    url,
    identifiers,
    snapshot_sha256: snapshotSha256,
  };
  return {
    ...normalized,
    metadata_sha256: `sha256:${createHash("sha256").update(stableMetadata(normalized)).digest("hex")}`,
  };
}

function parseCrossref(body: string, sourceId: string): Candidate[] {
  const parsed = parseJson(body, "Crossref") as { message?: { items?: unknown } };
  if (!Array.isArray(parsed.message?.items)) return [];
  return parsed.message.items.flatMap((raw) => {
    if (!isRecord(raw)) return [];
    const title = firstString(raw.title);
    const publishedAt = crossrefDate(raw);
    const url = stringValue(raw.URL);
    if (!title || !publishedAt || !url) return [];
    return [{
      source_id: sourceId,
      source_type: "crossref" as const,
      title,
      authors: Array.isArray(raw.author) ? raw.author.flatMap(crossrefAuthor) : [],
      published_at: publishedAt,
      venue: firstString(raw["container-title"]) ?? stringValue(raw.publisher),
      url,
      identifiers: { doi: stringValue(raw.DOI), pmid: null, arxiv: null },
      abstract: stringValue(raw.abstract),
    }];
  });
}

function parsePubmed(body: string, sourceId: string): Candidate[] {
  const parsed = parseJson(body, "PubMed") as { result?: Record<string, unknown> };
  const result = parsed.result;
  const uids = result && Array.isArray(result.uids) ? result.uids.filter((item): item is string => typeof item === "string") : [];
  return uids.flatMap((uid) => {
    const raw = result?.[uid];
    if (!isRecord(raw)) return [];
    const title = stringValue(raw.title);
    const publishedAt = parseLooseDate(stringValue(raw.epubdate) ?? stringValue(raw.pubdate));
    if (!title || !publishedAt) return [];
    const articleIds = Array.isArray(raw.articleids) ? raw.articleids.filter(isRecord) : [];
    const doi = stringValue(articleIds.find((id) => id.idtype === "doi")?.value);
    const pmid = stringValue(articleIds.find((id) => id.idtype === "pubmed")?.value) ?? uid;
    return [{
      source_id: sourceId,
      source_type: "pubmed" as const,
      title,
      authors: Array.isArray(raw.authors) ? raw.authors.flatMap((author) => isRecord(author) && typeof author.name === "string" ? [author.name] : []) : [],
      published_at: publishedAt,
      venue: stringValue(raw.fulljournalname) ?? stringValue(raw.source),
      url: `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(pmid)}/`,
      identifiers: { doi, pmid, arxiv: null },
      abstract: null,
    }];
  });
}

function parseGithubReleases(body: string, sourceId: string): Candidate[] {
  const parsed = parseJson(body, "GitHub releases");
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((raw) => {
    if (!isRecord(raw) || raw.draft === true) return [];
    const title = stringValue(raw.name) ?? stringValue(raw.tag_name);
    const publishedAt = stringValue(raw.published_at) ?? stringValue(raw.created_at);
    const url = stringValue(raw.html_url);
    if (!title || !publishedAt || !url) return [];
    const author = isRecord(raw.author) ? stringValue(raw.author.login) : null;
    return [{
      source_id: sourceId,
      source_type: "github_releases" as const,
      title,
      authors: author ? [author] : [],
      published_at: publishedAt,
      venue: sourceId.split(":").slice(1).join(":") || "GitHub Releases",
      url,
      identifiers: { doi: null, pmid: null, arxiv: null },
      abstract: null,
    }];
  });
}

function parseArxiv(body: string, sourceId: string): Candidate[] {
  assertSafeXml(body);
  return xmlBlocks(body, "entry").flatMap((entry) => {
    const idUrl = xmlText(entry, "id");
    const title = xmlText(entry, "title");
    const publishedAt = xmlText(entry, "published") ?? xmlText(entry, "updated");
    if (!idUrl || !title || !publishedAt) return [];
    const arxiv = idUrl.match(/\/abs\/([^?#]+)/)?.[1]?.replace(/v\d+$/, "") ?? null;
    return [{
      source_id: sourceId,
      source_type: "arxiv" as const,
      title,
      authors: xmlBlocks(entry, "author").flatMap((author) => xmlText(author, "name") ? [xmlText(author, "name")!] : []),
      published_at: publishedAt,
      venue: "arXiv",
      url: idUrl,
      identifiers: { doi: xmlText(entry, "arxiv:doi") ?? xmlText(entry, "doi"), pmid: null, arxiv },
      abstract: xmlText(entry, "summary"),
    }];
  });
}

function parseFeed(body: string, sourceId: string): Candidate[] {
  assertSafeXml(body);
  const atomEntries = xmlBlocks(body, "entry");
  const rssItems = xmlBlocks(body, "item");
  return [...atomEntries, ...rssItems].flatMap((entry) => {
    const title = xmlText(entry, "title");
    const publishedAt = xmlText(entry, "published") ?? xmlText(entry, "updated") ?? xmlText(entry, "pubDate") ?? xmlText(entry, "dc:date");
    const link = xmlAttribute(entry, "link", "href") ?? xmlText(entry, "link") ?? xmlText(entry, "guid");
    if (!title || !publishedAt || !link) return [];
    const authors = xmlBlocks(entry, "author").flatMap((author) => {
      const value = xmlText(author, "name") ?? stripXml(author);
      return value ? [value] : [];
    });
    const creator = xmlText(entry, "dc:creator");
    if (creator && authors.length === 0) authors.push(creator);
    return [{
      source_id: sourceId,
      source_type: "feed" as const,
      title,
      authors,
      published_at: parseLooseDate(publishedAt) ?? publishedAt,
      venue: xmlText(entry, "source"),
      url: link,
      identifiers: { doi: extractDoi(entry), pmid: null, arxiv: null },
      abstract: xmlText(entry, "summary") ?? xmlText(entry, "description"),
    }];
  });
}

function crossrefDate(raw: Record<string, unknown>): string | null {
  for (const key of ["published-online", "published", "issued", "created", "indexed"] as const) {
    const value = raw[key];
    if (!isRecord(value)) continue;
    const parts = Array.isArray(value["date-parts"]) && Array.isArray(value["date-parts"][0])
      ? value["date-parts"][0] as unknown[]
      : null;
    if (parts && typeof parts[0] === "number") {
      const year = parts[0];
      const month = typeof parts[1] === "number" ? parts[1] : 1;
      const day = typeof parts[2] === "number" ? parts[2] : 1;
      return new Date(Date.UTC(year, month - 1, day)).toISOString();
    }
    const dateTime = stringValue(value["date-time"]);
    if (dateTime) return dateTime;
  }
  return null;
}

function crossrefAuthor(raw: unknown): string[] {
  if (!isRecord(raw)) return [];
  const name = [stringValue(raw.given), stringValue(raw.family)].filter(Boolean).join(" ");
  return name ? [name] : [];
}

function canonicalizeUrl(value: string, identifiers: { doi: string | null; pmid: string | null; arxiv: string | null }): string {
  if (identifiers.doi) return `https://doi.org/${encodeURIComponent(identifiers.doi).replace(/%2F/gi, "/")}`;
  if (identifiers.pmid) return `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(identifiers.pmid)}/`;
  if (identifiers.arxiv) return `https://arxiv.org/abs/${encodeURIComponent(identifiers.arxiv)}`;
  const url = new URL(value);
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url.toString();
}

function normalizeDoi(value: string | null): string | null {
  if (!value) return null;
  return value.trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").toLowerCase() || null;
}

function normalizeArxiv(value: string | null): string | null {
  if (!value) return null;
  return value.trim().replace(/^arxiv:/i, "").replace(/v\d+$/i, "").toLowerCase() || null;
}

function normalizeIdentifier(value: string | null): string | null {
  return value?.trim().toLowerCase() || null;
}

function normalizeDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid publication date: ${value}`);
  return date.toISOString();
}

function parseLooseDate(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function normalizeText(value: string): string {
  return decodeXmlEntities(stripXml(value)).normalize("NFKC").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim();
}

function stableMetadata(candidate: Candidate): string {
  return JSON.stringify({
    title: normalizeText(candidate.title).toLowerCase(),
    authors: candidate.authors.map(normalizeText),
    published_at: normalizeDate(candidate.published_at),
    venue: candidate.venue ? normalizeText(candidate.venue) : null,
  });
}

function assertSafeXml(body: string): void {
  if (/<!DOCTYPE|<!ENTITY/i.test(body)) throw new Error("XML document types and entities are not allowed.");
}

function xmlBlocks(xml: string, tag: string): string[] {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...xml.matchAll(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\/${escaped}>`, "gi"))].map((match) => match[1] ?? "");
}

function xmlText(xml: string, tag: string): string | null {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = xml.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\/${escaped}>`, "i"));
  return match?.[1] ? normalizeText(match[1]) || null : null;
}

function xmlAttribute(xml: string, tag: string, attribute: string): string | null {
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedAttribute = attribute.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = xml.match(new RegExp(`<${escapedTag}\\b[^>]*\\b${escapedAttribute}=(?:"([^"]*)"|'([^']*)')`, "i"));
  const value = match?.[1] ?? match?.[2];
  return value ? decodeXmlEntities(value).trim() : null;
}

function stripXml(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]*>/g, " ");
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|amp|lt|gt|quot|apos);/gi, (entity, decimal: string | undefined, hexadecimal: string | undefined) => {
    if (decimal) return String.fromCodePoint(Number(decimal));
    if (hexadecimal) return String.fromCodePoint(Number.parseInt(hexadecimal, 16));
    return ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" } as Record<string, string>)[entity.toLowerCase()] ?? entity;
  });
}

function extractDoi(value: string): string | null {
  return value.match(/10\.\d{4,9}\/[\w.()/:;-]+/i)?.[0] ?? null;
}

function parseJson(body: string, label: string): unknown {
  try { return JSON.parse(body) as unknown; } catch { throw new Error(`${label} returned invalid JSON.`); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function firstString(value: unknown): string | null {
  return Array.isArray(value) ? stringValue(value[0]) : stringValue(value);
}
