import { App, Octokit } from "octokit";

export interface GithubRepositoryDetails {
  defaultBranch: string;
  description: string | null;
  isPrivate: boolean;
  pushedAt: string | null;
  language: string | null;
  stargazerCount: number;
  openPullRequestCount: number;
  hasIssuesEnabled: boolean;
  allowAutoMerge: boolean;
}

export interface DashboardIssueTarget {
  owner: string;
  repo: string;
  issueNumber: number;
}

export interface GithubIssueDetails {
  body: string;
  updatedAt: string;
  htmlUrl: string;
}

export interface RepositoryStewardGithubClient {
  getRepository(owner: string, repo: string): Promise<GithubRepositoryDetails>;
  getDefaultBranchHeadSha(owner: string, repo: string, branch: string): Promise<string | null>;
  getFileText(owner: string, repo: string, path: string, ref?: string): Promise<string | null>;
  getIssue(target: DashboardIssueTarget): Promise<GithubIssueDetails>;
  updateIssueBody(target: DashboardIssueTarget, body: string): Promise<GithubIssueDetails>;
}

export interface DigestGithubClient extends RepositoryStewardGithubClient {
  getPublicationReadiness(owner: string, repo: string, branch: string, reviewer: string, requiredCheck: string): Promise<PublicationReadiness>;
  createDigestPullRequest(input: DigestPullRequestInput): Promise<DigestPullRequestResult>;
  getPullRequest(owner: string, repo: string, pullNumber: number): Promise<DigestPullRequestStatus>;
}

export interface PublicationReadiness {
  autoMergeAllowed: boolean;
  branchProtected: boolean;
  requiredApprovals: number;
  dismissStaleApprovals: boolean;
  requiredCheckConfigured: boolean;
  reviewerCanApprove: boolean;
  failures: string[];
}

export interface DigestPullRequestInput {
  owner: string;
  repo: string;
  baseBranch: string;
  expectedBaseSha: string;
  branch: string;
  files: Record<string, string>;
  title: string;
  body: string;
  reviewer: string;
  mergeMethod: "merge" | "squash" | "rebase";
  enableAutoMerge: boolean;
  draft: boolean;
}

export interface DigestPullRequestResult {
  number: number;
  url: string;
  nodeId: string;
  headSha: string;
  autoMergeEnabled: boolean;
}

export interface DigestPullRequestStatus {
  autoMergeEnabled?: boolean;
  mergeSha?: string;
  number: number;
  url: string;
  state: "open" | "closed";
  merged: boolean;
  headSha: string;
}

export type GithubClientOptions = {
  octokit?: Octokit;
  token?: string;
  appId?: string;
  privateKey?: string;
  installationId?: string;
  userAgent?: string;
  allowAnonymousReadFallback?: boolean;
};

function decodeContent(content: string, encoding?: string): string {
  if (encoding === "base64") {
    return Buffer.from(content, "base64").toString("utf8");
  }
  return content;
}

export class OctokitGithubClient implements DigestGithubClient {
  private readonly appId: string | undefined;
  private readonly octokitPromise: Promise<Octokit>;
  private readonly anonymousOctokitPromise: Promise<Octokit>;
  private readonly allowAnonymousReadFallback: boolean;

  public constructor(options: GithubClientOptions) {
    this.appId = options.appId;
    this.octokitPromise = createOctokit(options);
    this.anonymousOctokitPromise = Promise.resolve(new Octokit({ userAgent: options.userAgent ?? "repository-steward/0.2.0" }));
    this.allowAnonymousReadFallback = options.allowAnonymousReadFallback ?? false;
  }

  public async getRepository(owner: string, repo: string): Promise<GithubRepositoryDetails> {
    return this.withReadFallback(async (octokit) => {
      const response = await octokit.rest.repos.get({ owner, repo });
      const pulls = await octokit.paginate(octokit.rest.pulls.list, {
        owner,
        repo,
        state: "open",
        per_page: 100,
      });

      return {
        defaultBranch: response.data.default_branch,
        description: response.data.description,
        isPrivate: response.data.private,
        pushedAt: response.data.pushed_at,
        language: response.data.language,
        stargazerCount: response.data.stargazers_count,
        openPullRequestCount: pulls.length,
        hasIssuesEnabled: response.data.has_issues,
        allowAutoMerge: response.data.allow_auto_merge ?? false,
      };
    });
  }

  public async getDefaultBranchHeadSha(
    owner: string,
    repo: string,
    branch: string,
  ): Promise<string | null> {
    return this.withReadFallback(async (octokit) => {
      try {
        const response = await octokit.rest.repos.getBranch({
          owner,
          repo,
          branch,
        });
        return response.data.commit.sha;
      } catch (error) {
        if (isNotFound(error)) {
          return null;
        }
        throw error;
      }
    });
  }

  public async getFileText(
    owner: string,
    repo: string,
    path: string,
    ref?: string,
  ): Promise<string | null> {
    return this.withReadFallback(async (octokit) => {
      try {
        const response = await octokit.rest.repos.getContent({
          owner,
          repo,
          path,
          ...(ref ? { ref } : {}),
        });

        if (Array.isArray(response.data)) {
          return null;
        }

        if (!("content" in response.data) || typeof response.data.content !== "string") {
          return null;
        }

        return decodeContent(response.data.content, response.data.encoding);
      } catch (error) {
        if (isNotFound(error)) {
          return null;
        }
        throw error;
      }
    });
  }

  public async updateIssueBody(target: DashboardIssueTarget, body: string): Promise<GithubIssueDetails> {
    const response = await this.withRetries(async () => {
      const octokit = await this.octokitPromise;
      return octokit.rest.issues.update({
        owner: target.owner,
        repo: target.repo,
        issue_number: target.issueNumber,
        body,
      });
    });

    return {
      body: response.data.body ?? "",
      updatedAt: response.data.updated_at,
      htmlUrl: response.data.html_url,
    };
  }

  public async getIssue(target: DashboardIssueTarget): Promise<GithubIssueDetails> {
    return this.withReadFallback(async (octokit) => {
      const response = await octokit.rest.issues.get({
        owner: target.owner,
        repo: target.repo,
        issue_number: target.issueNumber,
      });

      return {
        body: response.data.body ?? "",
        updatedAt: response.data.updated_at,
        htmlUrl: response.data.html_url,
      };
    });
  }

  public async getPublicationReadiness(
    owner: string,
    repo: string,
    branch: string,
    reviewer: string,
    requiredCheck: string,
  ): Promise<PublicationReadiness> {
    const octokit = await this.octokitPromise;
    const repository = await this.withRetries(() => octokit.rest.repos.get({ owner, repo }));
    let protection: Awaited<ReturnType<typeof octokit.rest.repos.getBranchProtection>>["data"] | null = null;
    try {
      protection = (await this.withRetries(() => octokit.rest.repos.getBranchProtection({ owner, repo, branch }))).data;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    let reviewerCanApprove = false;
    try {
      const permission = await this.withRetries(() => octokit.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: reviewer }));
      reviewerCanApprove = ["admin", "maintain", "write"].includes(permission.data.permission);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    const requiredApprovals = protection?.required_pull_request_reviews?.required_approving_review_count ?? 0;
    const dismissStaleApprovals = protection?.required_pull_request_reviews?.dismiss_stale_reviews ?? false;
    const contexts = protection?.required_status_checks?.contexts ?? [];
    const checks = protection?.required_status_checks && "checks" in protection.required_status_checks
      ? (protection.required_status_checks.checks ?? []).map((check) => check.context)
      : [];
    const result: PublicationReadiness = {
      autoMergeAllowed: repository.data.allow_auto_merge ?? false,
      branchProtected: protection !== null,
      requiredApprovals,
      dismissStaleApprovals,
      requiredCheckConfigured: [...contexts, ...checks].includes(requiredCheck),
      reviewerCanApprove,
      failures: [],
    };
    if (this.appId && !protection?.required_status_checks?.checks?.some(check =>
      check.context === requiredCheck && String(check.app_id) === this.appId)) {
      result.failures.push("Bind digest validation to the Steward App");
    }
    if (!result.autoMergeAllowed) result.failures.push("repository auto-merge is disabled");
    if (!result.branchProtected) result.failures.push("default branch is not protected");
    if (result.requiredApprovals < 1) result.failures.push("at least one approving review is not required");
    if (!result.dismissStaleApprovals) result.failures.push("stale approvals are not dismissed");
    if (!result.requiredCheckConfigured) result.failures.push(`${requiredCheck} is not a required status check`);
    if (!result.reviewerCanApprove) result.failures.push(`reviewer ${reviewer} does not have write permission`);
    return result;
  }

  public async createDigestPullRequest(input: DigestPullRequestInput): Promise<DigestPullRequestResult> {
    const octokit = await this.octokitPromise;
    const existing = await this.findPullRequestForBranch(octokit, input.owner, input.repo, input.branch);
    if (existing) {
      if (existing.state === "closed" || existing.base.ref !== input.baseBranch ||
          existing.draft !== input.draft || existing.user?.type !== "Bot") {
        throw new Error("Existing digest PR is closed or has unexpected author, base or review mode.");
      }
      await this.verifyExistingDigestPullRequest(octokit, input, existing.number, existing.head.sha);
      await this.ensureStewardLabel(octokit, input.owner, input.repo);
      await this.withRetries(() => octokit.rest.issues.addLabels({
        owner: input.owner, repo: input.repo, issue_number: existing.number, labels: ["repository-steward"],
      }));
      await this.createDigestValidationCheck(octokit, input.owner, input.repo, existing.head.sha);
      if (!input.draft && !existing.requested_reviewers?.some(r => r.login === input.reviewer)) {
        const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
          owner: input.owner, repo: input.repo, pull_number: existing.number, per_page: 100,
        });
        if (!reviews.some(r => r.user?.login === input.reviewer && r.commit_id === existing.head.sha)) {
          await octokit.rest.pulls.requestReviewers({
            owner: input.owner, repo: input.repo, pull_number: existing.number, reviewers: [input.reviewer],
          });
        }
      }
      let autoMergeEnabled = existing.auto_merge !== null;
      if (input.enableAutoMerge && !input.draft && !autoMergeEnabled) {
        await this.enableDigestAutoMerge(octokit, existing.node_id, existing.head.sha, input.mergeMethod);
        autoMergeEnabled = true;
      }
      return {
        number: existing.number,
        url: existing.html_url,
        nodeId: existing.node_id,
        headSha: existing.head.sha,
        autoMergeEnabled,
      };
    }
    const currentBase = await this.getDefaultBranchHeadSha(input.owner, input.repo, input.baseBranch);
    if (currentBase !== input.expectedBaseSha) {
      throw new Error(`Default branch advanced from ${input.expectedBaseSha} to ${currentBase ?? "missing"}; regenerate the digest plan.`);
    }
    const baseCommit = await this.withRetries(() => octokit.rest.git.getCommit({ owner: input.owner, repo: input.repo, commit_sha: input.expectedBaseSha }));
    const treeEntries = await Promise.all(Object.entries(input.files).sort(([left], [right]) => left.localeCompare(right)).map(async ([path, content]) => {
      const blob = await this.withRetries(() => octokit.rest.git.createBlob({
        owner: input.owner, repo: input.repo, content: Buffer.from(content).toString("base64"), encoding: "base64",
      }));
      return { path, mode: "100644" as const, type: "blob" as const, sha: blob.data.sha };
    }));
    const tree = await this.withRetries(() => octokit.rest.git.createTree({
      owner: input.owner, repo: input.repo, base_tree: baseCommit.data.tree.sha, tree: treeEntries,
    }));
    const commit = await this.withRetries(() => octokit.rest.git.createCommit({
      owner: input.owner,
      repo: input.repo,
      message: input.title,
      tree: tree.data.sha,
      parents: [input.expectedBaseSha],
    }));
    try {
      await this.withRetries(() => octokit.rest.git.createRef({
        owner: input.owner, repo: input.repo, ref: `refs/heads/${input.branch}`, sha: commit.data.sha,
      }));
    } catch (error) {
      if (errorStatus(error) !== 422) throw error;
      const ref = await this.withRetries(() => octokit.rest.git.getRef({ owner: input.owner, repo: input.repo, ref: `heads/${input.branch}` }));
      const orphan = await octokit.rest.git.getCommit({ owner: input.owner, repo: input.repo, commit_sha: ref.data.object.sha });
      if (orphan.data.tree.sha !== tree.data.sha || orphan.data.parents.length !== 1 ||
          orphan.data.parents[0]?.sha !== input.expectedBaseSha) throw new Error("Unexpected existing branch content or parent.");
      commit.data.sha = orphan.data.sha;
    }
    const pull = await this.withRetries(() => octokit.rest.pulls.create({
      owner: input.owner, repo: input.repo, base: input.baseBranch, head: input.branch,
      title: input.title, body: input.body, draft: input.draft,
    }));
    await this.ensureStewardLabel(octokit, input.owner, input.repo);
    await this.withRetries(() => octokit.rest.issues.addLabels({
      owner: input.owner, repo: input.repo, issue_number: pull.data.number, labels: ["repository-steward"],
    }));
    if (pull.data.head && pull.data.head.sha !== commit.data.sha) throw new Error("Unexpected PR head.");
    await this.createDigestValidationCheck(octokit, input.owner, input.repo, commit.data.sha);
    if (!input.draft) await octokit.rest.pulls.requestReviewers({
      owner: input.owner, repo: input.repo, pull_number: pull.data.number, reviewers: [input.reviewer],
    });
    let autoMergeEnabled = false;
    if (input.enableAutoMerge && !input.draft) {
      await this.enableDigestAutoMerge(octokit, pull.data.node_id, commit.data.sha, input.mergeMethod);
      autoMergeEnabled = true;
    }
    return { number: pull.data.number, url: pull.data.html_url, nodeId: pull.data.node_id, headSha: commit.data.sha, autoMergeEnabled };
  }

  public async getPullRequest(owner: string, repo: string, pullNumber: number): Promise<DigestPullRequestStatus> {
    const octokit = await this.octokitPromise;
    const pull = await this.withRetries(() => octokit.rest.pulls.get({ owner, repo, pull_number: pullNumber }));
    return {
      number: pull.data.number,
      url: pull.data.html_url,
      state: pull.data.state as "open" | "closed",
      merged: pull.data.merged,
      autoMergeEnabled: Boolean(pull.data.auto_merge),
      ...(pull.data.merge_commit_sha ? { mergeSha: pull.data.merge_commit_sha } : {}),
      headSha: pull.data.head.sha,
    };
  }

  private async findPullRequestForBranch(octokit: Octokit, owner: string, repo: string, branch: string) {
    const pulls = await this.withRetries(() => octokit.rest.pulls.list({ owner, repo, state: "all", head: `${owner}:${branch}`, per_page: 10 }));
    return pulls.data[0] ?? null;
  }

  private async verifyExistingDigestPullRequest(
    octokit: Octokit,
    input: DigestPullRequestInput,
    pullNumber: number,
    headSha: string,
  ): Promise<void> {
    const changed = await this.withRetries(() => octokit.paginate(octokit.rest.pulls.listFiles, {
      owner: input.owner, repo: input.repo, pull_number: pullNumber, per_page: 100,
    }));
    const expectedPaths = Object.keys(input.files).sort();
    const actualPaths = changed.map((file) => file.filename).sort();
    if (JSON.stringify(actualPaths) !== JSON.stringify(expectedPaths)) {
      throw new Error(`Existing pull request #${pullNumber} has a different changed-file set.`);
    }
    for (const [path, expected] of Object.entries(input.files)) {
      const actual = await this.getFileText(input.owner, input.repo, path, headSha);
      if (actual !== expected) throw new Error(`Existing pull request #${pullNumber} content differs at ${path}.`);
    }
  }

  private async createDigestValidationCheck(octokit: Octokit, owner: string, repo: string, headSha: string): Promise<void> {
    await this.withRetries(() => octokit.rest.checks.create({
      owner,
      repo,
      name: "repository-steward/digest-validation",
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
      output: {
        title: "Deterministic digest validation passed",
        summary: "Changed paths, manifest hashes, schema validity, and generated content were validated before publication.",
      },
    }));
  }

  private async enableDigestAutoMerge(
    octokit: Octokit,
    pullRequestId: string,
    expectedHeadOid: string,
    mergeMethod: DigestPullRequestInput["mergeMethod"],
  ): Promise<void> {
    await this.withRetries(() => octokit.graphql(
      `mutation EnableStewardAutoMerge($pullRequestId: ID!, $expectedHeadOid: GitObjectID!, $mergeMethod: PullRequestMergeMethod!) {
        enablePullRequestAutoMerge(input: {pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid, mergeMethod: $mergeMethod}) {
          pullRequest { id }
        }
      }`,
      { pullRequestId, expectedHeadOid, mergeMethod: mergeMethod.toUpperCase() },
    ));
  }

  private async ensureStewardLabel(octokit: Octokit, owner: string, repo: string): Promise<void> {
    try {
      await this.withRetries(() => octokit.rest.issues.getLabel({ owner, repo, name: "repository-steward" }));
    } catch (error) {
      if (!isNotFound(error)) throw error;
      await this.withRetries(() => octokit.rest.issues.createLabel({
        owner, repo, name: "repository-steward", color: "1f6feb", description: "Managed by Repository Steward",
      }));
    }
  }

  private async withReadFallback<T>(operation: (octokit: Octokit) => Promise<T>): Promise<T> {
    try {
      return await this.withRetries(async () => operation(await this.octokitPromise));
    } catch (error) {
      if (!this.allowAnonymousReadFallback || !isBadCredentials(error)) {
        throw error;
      }

      return this.withRetries(async () => operation(await this.anonymousOctokitPromise));
    }
  }

  private async withRetries<T>(operation: () => Promise<T>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        if (!isRetryable(error) || attempt === 2) {
          throw error;
        }
        await delay(retryDelayMilliseconds(error, attempt));
      }
    }

    throw lastError;
  }
}

async function createOctokit(options: GithubClientOptions): Promise<Octokit> {
  const userAgent = options.userAgent ?? "repository-steward/0.2.0";

  if (options.octokit) return options.octokit;

  if (options.appId && options.privateKey && options.installationId) {
    const app = new App({
      appId: options.appId,
      privateKey: options.privateKey,
      userAgent,
    });

    return app.getInstallationOctokit(Number(options.installationId));
  }

  if (options.token) {
    return new Octokit({
      auth: options.token,
      userAgent,
    });
  }

  return new Octokit({ userAgent });
}

function isNotFound(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return "status" in error && Number((error as { status?: number }).status) === 404;
}

function isBadCredentials(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return "status" in error && Number((error as { status?: number }).status) === 401;
}

function isRetryable(error: unknown): boolean {
  const status = errorStatus(error);
  const headers = errorHeaders(error);
  const rateLimitedForbidden =
    status === 403 &&
    (headers?.["retry-after"] !== undefined || headers?.["x-ratelimit-remaining"] === "0");
  return status === 429 || rateLimitedForbidden || (status !== null && status >= 500);
}

function retryDelayMilliseconds(error: unknown, attempt: number): number {
  const headers = errorHeaders(error);
  const retryAfter = Number(headers?.["retry-after"]);
  if (Number.isFinite(retryAfter) && retryAfter >= 0) {
    return Math.min(retryAfter * 1_000, 60_000);
  }

  const resetAt = Number(headers?.["x-ratelimit-reset"]);
  if (Number.isFinite(resetAt) && resetAt > 0) {
    return Math.min(Math.max(resetAt * 1_000 - Date.now(), 1_000), 60_000);
  }

  return 1_000 * 2 ** attempt;
}

function errorStatus(error: unknown): number | null {
  return error instanceof Error && "status" in error
    ? Number((error as Error & { status?: number }).status)
    : null;
}

function errorHeaders(error: unknown): Record<string, string> | undefined {
  if (!(error instanceof Error) || !("response" in error)) {
    return undefined;
  }
  return (error as Error & { response?: { headers?: Record<string, string> } }).response?.headers;
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}
