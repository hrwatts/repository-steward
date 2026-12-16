import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboard, unrelated } from "../../apps/digest-runner/src/cloud.js";
import { runDailyDigest } from "../../apps/digest-runner/src/index.js";
import { seal, unseal, StateVault } from "../../apps/digest-runner/src/vault.js";
import { createDigestStore } from "../../packages/digest-store/src/index.js";
import type { DigestPullRequestInput, DigestGithubClient } from "../../packages/github-client/src/index.js";
import { test } from "../harness.js";

test("encrypted checkpoints authenticate position, content and key", () => {
  const key = randomBytes(32);
  const data = Buffer.from("private source receipt");
  const encrypted = seal(data,key,"0");
  assert.ok(!encrypted.includes(data));
  assert.deepEqual(unseal(encrypted,key,"0"),data);
  assert.throws(()=>unseal(encrypted,key,"1"));
  assert.throws(()=>unseal(encrypted,randomBytes(32),"0"));
  encrypted[31] = 1 ^ encrypted[31]!;
  assert.throws(()=>unseal(encrypted,key,"0"));
});

test("research dashboard preserves maintenance and operator text and refreshes in place", () => {
  const body = "Operator\n<!-- repository-steward:managed:start -->\nunchanged";
  const render = (s:string) => dashboard(s,[],["hrwatts/gem-lasso"],"2026-12-16","observe");
  assert.equal(render(render(body)),render(body));
  assert.ok(render(body).startsWith("Operator\n"));
  assert.ok(render(body).endsWith("<!-- repository-steward:managed:start -->\nunchanged"));
  assert.throws(()=>render("<!-- steward:research:start -->"));
  assert.ok(unrelated([{filename:"src/a.ts"}],1));
  assert.ok(!unrelated([{filename:"src/a.ts"}],2));
  assert.ok(!unrelated([{filename:"file",previous_filename:"research-updates/a.md"}],1));
});

test("three days of evidence survive restart, decline, merge, index rebuild and failed collection", async () => {
  const dir = mkdtempSync(join(tmpdir(),"steward-queue-"));
  const original = globalThis.fetch;
  try {
    const name = "hrwatts/example";
    const inventoryPath = join(dir,"inventory.json");
    writeFileSync(inventoryPath,JSON.stringify([{name,archetype:"python-library",default_branch:"main",
      language_profiles:["python"],paths_of_interest:["README.md"], daily_digest:{
        enabled:true, reviewer:"hrwatts", subject:{include_phrases:["lasso"],required_keywords:["lasso"],
        exclude_keywords:[],preferred_venues:[]},
        sources:[{id:"papers",type:"crossref",query:"lasso",work_types:["journal-article"],required:true}],
        selection:{maximum_age_days:7,maximum_items:10,minimum_score:8},
        publication:{target_directory:"research-updates",merge_method:"squash",auto_merge_after_approval:true,publish_no_change:true}
      }}]));
    let db = join(dir,"before.db");
    let requests = 0;
    globalThis.fetch = async () => {requests++; return Response.json({message:{items:[]}});};
    let state = "open";
    const pulls: DigestPullRequestInput[] = [];
    let merged: Record<string,string> = {};
    const client = {
      async getRepository(){return {defaultBranch:"main",description:null,isPrivate:false,pushedAt:null,language:"Python",
        stargazerCount:0,openPullRequestCount:0,hasIssuesEnabled:true};},
      async getDefaultBranchHeadSha(){return "a".repeat(40);},
      async getFileText(_o:string,_r:string,path:string){return merged[path] ?? null;},
      async getPublicationReadiness(){return {failures:[]};},
      async createDigestPullRequest(input:DigestPullRequestInput){
        pulls.push(input);state="open";
        return {number:pulls.length,url:"https://github.com/hrwatts/example/pull/"+pulls.length,headSha:"abc",autoMergeEnabled:true};
      },
      async getPullRequest(){return {state:state==="open"?"open":"closed",merged:state==="merged",headSha:"abc"};},
    } as unknown as DigestGithubClient;
    const run = (day:number,operation:"daily"|"reconcile"="daily") => runDailyDigest({logicalDate:"2026-12-"+day,
      client,mode:"active",inventoryPath,databaseUrl:db,outputRoot:dir,operation});
    const first = await run(11);
    assert.equal(first.publications[0]?.error,null,first.publications[0]?.error ?? "");
    await run(12);await run(13);await run(13);
    assert.equal(pulls.length,1);
    assert.equal(requests,3);
    const git = (...args:string[])=>execFileSync("git",args,{cwd:dir,stdio:"pipe"});
    git("init","--bare","remote.git");
    git("init","-b","main","ledger");
    git("-C","ledger","remote","add","origin",join(dir,"remote.git"));
    const ledger=join(dir,"ledger");
    writeFileSync(join(ledger,"INITIALIZE"),"v1");
    const key=randomBytes(32);
    const vault=new StateVault(ledger,db,key);
    await vault.checkpoint();
    await vault.checkpoint();
    db=join(dir,"after.db");
    new StateVault(ledger,db,key).restore();
    state="declined";
    await run(13,"reconcile");
    assert.equal(pulls.length,2);
    merged=pulls[1]!.files;
    state="merged";
    await run(13,"reconcile");
    assert.equal(pulls.length,3);
    assert.match(pulls[2]!.files["research-updates/index.md"]!,/2026-12-12/);
    assert.doesNotMatch(pulls[2]!.files["research-updates/index.md"]!,/2026-12-11/);
    const restored = new StateVault(ledger,db,key);
    await restored.checkpoint();
    db=join(dir,"archive.db");
    const archived = new StateVault(ledger,db,key);
    archived.restore();
    archived.archiveCompleted("2026-12-20");
    const store=createDigestStore("sqlite://" + db);
    await store.initialize();
    const records=await store.listPublications();
    assert.equal(await store.loadPlan(records.find(r=>r.state==="merged")!.publication_key),null);
    assert.equal((await store.loadPublishedItems(name)).size,0);
    const live = await store.loadPlan(records.find(r=>r.logical_date==="2026-12-13")!.publication_key);
    assert.ok(live);
    assert.equal((await store.loadSnapshots(live.source_snapshot_sha256)).length,1);
    await store.close();
    assert.equal(records.find(r=>r.logical_date==="2026-12-11")?.state,"declined");
    assert.equal(records.find(r=>r.logical_date==="2026-12-12")?.state,"merged");
    globalThis.fetch=async()=>new Response("unavailable",{status:403});
    assert.equal((await run(14)).publications[0]?.state,"failed");
    assert.equal(pulls.length,3);
  } finally {
    globalThis.fetch=original;
    rmSync(dir,{recursive:true,force:true});
  }
});
