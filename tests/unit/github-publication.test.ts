import assert from "node:assert/strict";

import { OctokitGithubClient } from "../../packages/github-client/src/index.js";
import { test } from "../harness.js";

test("GitHub publication creates one SHA-bound reviewed auto-merge PR", async () => {
  const calls: string[] = [];
  let blob = 0;
  const octokit = {
    rest: {
      repos: {
        async getBranch() { calls.push("getBranch"); return { data: { commit: { sha: "base-sha" } } }; },
      },
      pulls: {
        async list() { calls.push("listPulls"); return { data: [] }; },
        async create() { calls.push("createPull"); return { data: { number: 7, html_url: "https://github.com/hrwatts/example/pull/7", node_id: "PR_node" } }; },
        async requestReviewers() { calls.push("requestReviewers"); return { data: {} }; },
      },
      git: {
        async getCommit() { calls.push("getCommit"); return { data: { tree: { sha: "base-tree" } } }; },
        async createBlob() { blob += 1; calls.push("createBlob"); return { data: { sha: `blob-${blob}` } }; },
        async createTree() { calls.push("createTree"); return { data: { sha: "tree-sha" } }; },
        async createCommit() { calls.push("createCommit"); return { data: { sha: "head-sha" } }; },
        async createRef() { calls.push("createRef"); return { data: {} }; },
      },
      issues: {
        async getLabel() { calls.push("getLabel"); return { data: {} }; },
        async addLabels() { calls.push("addLabels"); return { data: {} }; },
      },
      checks: {
        async create() { calls.push("createCheck"); return { data: {} }; },
      },
    },
    async graphql(_query: string, variables: Record<string, unknown>) {
      calls.push("enableAutoMerge");
      assert.equal(variables.expectedHeadOid, "head-sha");
      assert.equal(variables.mergeMethod, "SQUASH");
      return {};
    },
  };
  const client = new OctokitGithubClient({ octokit: octokit as never });
  const result = await client.createDigestPullRequest({
    owner: "hrwatts",
    repo: "example",
    baseBranch: "main",
    expectedBaseSha: "base-sha",
    branch: "repository-steward/digest/2026-11-24",
    files: {
      "research-updates/2026/2026-11-24.md": "digest\n",
      "research-updates/manifests/2026-11-24.json": "{}\n",
    },
    title: "Research updates for 2026-11-24",
    body: "Evidence",
    reviewer: "hrwatts",
    mergeMethod: "squash",
    enableAutoMerge: true,
    draft: false,
  });
  assert.equal(result.number, 7);
  assert.equal(result.headSha, "head-sha");
  assert.equal(result.autoMergeEnabled, true);
  assert.equal(calls.filter((call) => call === "createPull").length, 1);
  assert.deepEqual(calls.slice(-3), ["createCheck", "requestReviewers", "enableAutoMerge"]);
});

test("GitHub publication aborts before writes when the base SHA advances", async () => {
  const octokit = {
    rest: {
      repos: { async getBranch() { return { data: { commit: { sha: "new-base" } } }; } },
      pulls: { async list() { return { data: [] }; } },
    },
  };
  const client = new OctokitGithubClient({ octokit: octokit as never });
  await assert.rejects(client.createDigestPullRequest({
    owner: "hrwatts", repo: "example", baseBranch: "main", expectedBaseSha: "old-base",
    branch: "repository-steward/digest/2026-11-24", files: { "research-updates/index.md": "x\n" },
    title: "Digest", body: "Evidence", reviewer: "hrwatts", mergeMethod: "squash",
    enableAutoMerge: true, draft: false,
  }), /Default branch advanced/);
});
