import { createHash } from "node:crypto";

import { matchesProtectedPath } from "../../policy-engine/src/index.js";
import type { DailyDigestConfig, DigestPublicationPlan, RepositoryPolicy } from "../../shared-types/src/index.js";

export const digestValidationCheck = "repository-steward/digest-validation";

export function makePublicationKey(repository: string, logicalDate: string, configurationSha256: string): string {
  return `${repository}::${logicalDate}::${configurationSha256}`.toLowerCase();
}

export function digestConfigurationHash(config: DailyDigestConfig): string {
  return `sha256:${createHash("sha256").update(canonicalJson(config)).digest("hex")}`;
}

export function assertDigestPlanSafe(
  plan: DigestPublicationPlan,
  config: DailyDigestConfig,
  policy: RepositoryPolicy,
): void {
  const prefix = `${config.publication.target_directory}/`;
  for (const path of Object.keys(plan.files)) {
    if (!path.startsWith(prefix) || path.includes("..") || path.startsWith("/")) {
      throw new Error(`Digest publication path is outside the configured directory: ${path}`);
    }
    if (matchesProtectedPath(policy, path)) {
      throw new Error(`Digest publication path is protected by repository policy: ${path}`);
    }
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
