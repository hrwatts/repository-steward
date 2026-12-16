import { App, Octokit } from "octokit";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadRepositoryInventory } from "../../../packages/repository-discovery/src/index.js";
import { createDigestStore } from "../../../packages/digest-store/src/index.js";
import { digestValidationCheck } from "../../../packages/publication-planner/src/index.js";
import type { PublicationRecord } from "../../../packages/shared-types/src/index.js";
import { runDailyDigest, dateInTimezone } from "./index.js";
import { StateVault } from "./vault.js";

const start = "<!-- steward:research:start -->";
const end = "<!-- steward:research:end -->";
const central = { owner: "hrwatts", repo: "repository-steward" };
const active = ["auto_merge_enabled", "awaiting_review", "published"];
const today = () => dateInTimezone(new Date(), "America/Chicago");
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0,24);

export function dashboard(body: string, rows: PublicationRecord[], names: string[], date: string, mode: string) {
  const lines = [start, "## Daily research", "",
    "Search at 6:30 AM Chicago time · " + mode + " · [Review queue](https://github.com/pulls?q=is%3Aopen+is%3Apr+review-requested%3Ahrwatts+label%3Arepository-steward) · [Runs](https://github.com/hrwatts/repository-steward/actions/workflows/daily-digest.yml)", "",
    "Repository | Last collection (UTC) | Results | Review | Queued dates | Last merged",
    "---|---|---|---|---|---"];
  for (const name of names) {
    const history = rows.filter(r => r.repository === name).sort((a,b) => b.logical_date.localeCompare(a.logical_date));
    const last = history.find(r => r.collected_at);
    const latest = history[0];
    const open = history.find(r => active.includes(r.state));
    const queue = history.filter(r => r.state === "queued").reverse();
    const merged = history.find(r => r.state === "merged");
    const failed = history.find(r => r.state === "failed");
    const link = (r?: PublicationRecord) => r?.pull_request_url ? "[#" + r.pull_request_number + "](" + r.pull_request_url + ")" : "—";
    const status = failed ? "Failed " + failed.logical_date :
      latest ? latest.item_count + (latest.item_count === 1 ? " item" : " items") +
        (latest.optional_failures?.length ? " (partial)" : "") + " · " + latest.state : "Waiting";
    lines.push([name, last?.collected_at?.slice(0,16) ?? "—", status, link(open),
      queue.length ? queue.length + " · " + queue.slice(0,5).map(r => r.logical_date).join(", ") : "—", link(merged)].join(" | "));
  }
  lines.push("", "Latest scheduled search date: " + date, end);
  const section = lines.join("\n");
  if (!body.includes(start) && !body.includes(end)) {
    const marker = "<!-- repository-steward:managed:start -->";
    if (!body.includes(marker)) throw new Error("Maintenance block missing");
    return body.replace(marker, section + "\n\n" + marker);
  }
  if (body.split(start).length !== 2 || body.split(end).length !== 2 || body.indexOf(end) < body.indexOf(start))
    throw new Error("Invalid research dashboard markers");
  return body.slice(0,body.indexOf(start)) + section + body.slice(body.indexOf(end)+end.length);
}

async function notify(api: Octokit, owner: string, repo: string, issue_number: number, key: string, message: string, once = false) {
  const marker = "<!-- steward-alert-" + hash(key) + " -->";
  const args = {owner,repo,issue_number};
  for await (const page of api.paginate.iterator(api.rest.issues.listComments, { ...args, per_page: 100 })) {
    if (page.data.some(comment => comment.user?.type === "Bot" && comment.body?.includes(marker) &&
      (once || Date.now() - Date.parse(comment.created_at) < 86400000))) return;
  }
  await api.rest.issues.createComment({ ...args, body: message + "\n\n" + marker });
}

async function report(api: Octokit, app: Octokit, rows: PublicationRecord[], names: string[], mode: string) {
  const target = { ...central, issue_number: Number(required("DASHBOARD_ISSUE_NUMBER")) };
  const issue = (await api.rest.issues.get(target)).data;
  const body = dashboard(issue.body ?? "", rows, names, rows.map(r => r.logical_date).sort().at(-1) ?? today(), mode);
  if (body !== issue.body) {
    const updated = await api.rest.issues.update({...target, body});
    if (updated.data.body !== body) throw new Error("Dashboard verification failed");
  }
  for (const r of rows) {
    const repo = r.repository.split("/")[1]!;
    if (r.state === "failed") {
      await notify(api, central.owner, central.repo, target.issue_number, r.repository + hash(r.error ?? "failure"),
        "@hrwatts Research failed in " + r.repository + " for " + r.logical_date +
        ". [Inspect this run](https://github.com/hrwatts/repository-steward/actions/runs/" + process.env.GITHUB_RUN_ID + ") and retry that date.");
    }
    if (mode !== "observe" && active.includes(r.state) && r.pull_request_number && r.requested_at &&
        Date.now() - Date.parse(r.requested_at) >= 86400000) {
      const request = {owner: central.owner, repo, pull_number: r.pull_request_number};
      const reviews = await app.paginate(app.rest.pulls.listReviews, request);
      const approval = reviews.find(v => v.user?.login === r.reviewer && v.commit_id === r.head_sha && v.state === "APPROVED");
      if (approval) {
        await notify(api, central.owner, central.repo, target.issue_number, r.publication_key + "-merge",
          "@hrwatts Approved research PR still open. " + r.pull_request_url);
      } else if (!reviews.some(v => v.user?.login === r.reviewer && v.commit_id === r.head_sha)) {
        await notify(app, central.owner, repo, r.pull_request_number, r.publication_key,
          "@hrwatts This daily research record is awaiting review. [Review files](" + r.pull_request_url + "/files).", true);
      }
    }
  }
}

// A branch-wide required check also applies to ordinary PRs. Only report it
// as irrelevant after checking every changed path, including both sides of renames.
export function unrelated(files: {filename: string; previous_filename?: string}[], count: number) {
  return count > 0 && count === files.length && files.every(f =>
    ![f.filename, f.previous_filename].some(p => p && (p === "research-updates" || p.startsWith("research-updates/"))));
}

async function checkOrdinaryPulls(app: Octokit, names: string[]) {
  for (const name of names) {
    const args = {owner: central.owner, repo: name.split("/")[1]!};
    for (const pull of await app.paginate(app.rest.pulls.list,{...args, state:"open", base:"main", per_page:100})) {
      if (pull.head.ref.startsWith("repository-steward/") || pull.user?.login === "repository-steward-hrwatts[bot]") continue;
      const request = {...args, pull_number:pull.number};
      const details = (await app.rest.pulls.get(request)).data;
      const files = await app.paginate(app.rest.pulls.listFiles, {...request,per_page:100});
      if (!unrelated(files,details.changed_files) || (await app.rest.pulls.get(request)).data.head.sha !== details.head.sha) continue;
      const prior = await app.rest.checks.listForRef({...args,ref:details.head.sha,check_name:digestValidationCheck});
      if (prior.data.check_runs.some(c => String(c.app?.id) === process.env.GITHUB_APP_ID)) continue;
      await app.rest.checks.create({...args,head_sha:details.head.sha,name:digestValidationCheck,
        status:"completed",conclusion:"neutral", output:{title:"No research files changed",summary:"Digest validation does not apply."}});
    }
  }
}

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing " + name);
  return value;
}

async function main() {
  const api = new Octokit({auth:required("STEWARD_DASHBOARD_TOKEN")});
  const app = await new App({appId:required("GITHUB_APP_ID"), privateKey:required("GITHUB_PRIVATE_KEY")})
    .getInstallationOctokit(Number(required("GITHUB_INSTALLATION_ID")));
  const names = (await loadRepositoryInventory("examples/hrwatts/repositories.json")).filter(r=>r.daily_digest?.enabled).map(r=>r.name);
  if (names.length !== 5 || !names.every(n=>n.startsWith("hrwatts/"))) throw new Error("Unexpected portfolio");
  const operation = process.argv[2];
  const mode = process.env.STEWARD_STAGE || "observe";
  if (!["observe","pilot","active"].includes(mode)) throw new Error("Unknown rollout stage");
  const repo = process.env.RETRY_REPO;
  const date = process.env.RETRY_DATE;
  if (operation === "retry" && (!repo || !names.includes(repo) || !date || date > today() ||
      new Date(date).toISOString().slice(0,10) !== date)) throw new Error("Invalid retry");
  if (!["retry","daily","reconcile"].includes(operation ?? "")) throw new Error("Invalid operation");
  const db = resolve(".data/digest.db");
  const vault = new StateVault(resolve(".data/state"), db, Buffer.from(required("STEWARD_STATE_KEY"), "base64"));
  vault.restore();
  const store = createDigestStore(db);
  await store.initialize();
  try {
    if (operation === "daily") vault.archiveCompleted(new Date(Date.now()-7*86400000).toISOString().slice(0,10));
    const before = await store.listPublications(2147483647);
    const pilot = before.find(r => r.repository === "hrwatts/gem-lasso" && r.state === "merged");
    const pilotPassed = mode === "active" && pilot?.pull_request_number &&
      (await app.paginate(app.rest.pulls.listReviews, {owner:central.owner, repo:"gem-lasso",
        pull_number:pilot.pull_request_number})).some(r => r.state === "APPROVED" &&
          r.user?.login === pilot.reviewer && r.commit_id === pilot.head_sha);
    const publishOnly = mode === "observe" ? [] : mode === "pilot" || !pilotPassed ? ["hrwatts/gem-lasso"] : names;
    if (operation === "retry" && !before.some(r => r.logical_date === date && r.repository === repo && r.state === "failed"))
      throw new Error("Only failed records can be retried");
    const result = await runDailyDigest({ databaseUrl:db, mode:mode === "observe" ? "observe" : "active",
      publishOnly, checkpoint:()=>vault.checkpoint(), operation:operation === "reconcile" ? "reconcile" : operation === "retry" ? "retry" : "daily",
      ...(operation === "retry" && repo && date ? {repository:repo, logicalDate:date} : {}) });
    await vault.checkpoint();
    const rows = await store.listPublications(2147483647);
    await report(api,app,rows,names,mode === "active" && !pilotPassed ? "pilot" : mode);
    if (mode !== "observe" && operation === "reconcile") await checkOrdinaryPulls(app,names);
    if (operation === "daily" && result.publications.length !== names.length) throw new Error("Incomplete portfolio");
    for (const r of result.publications) console.log(r.repository,r.logical_date,r.state,r.item_count);
    if (rows.some(r => r.state === "failed")) {
      writeFileSync(".data/reported","1");
      process.exitCode=1;
    }
  } finally {
    await store.close();
    await vault.checkpoint();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(async error => {
    console.error("Digest job failed",error instanceof Error ? error.message : "unknown");
    process.exitCode=1;
  });
}
