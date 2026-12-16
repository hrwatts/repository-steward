import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const base = "repos/hrwatts/repository-steward";
const url = "https://github.com/hrwatts/repository-steward";
const request = path => JSON.parse(execFileSync("gh",["api",base+path],{encoding:"utf8",maxBuffer:8e6}));
const chicago = time => new Intl.DateTimeFormat("sv-SE",{timeZone:"America/Chicago"}).format(new Date(time));
const today = chicago(Date.now());
const issue = "/issues/" + Number(process.env.ISSUE_NUMBER);
const problems = [];
const body = request(issue).body.split("<!-- steward:research:start -->")[1]?.split("<!-- steward:research:end -->")[0] ?? "";
const inventory = JSON.parse(readFileSync("examples/hrwatts/repositories.json","utf8"));
for(const {name} of inventory.filter(item=>item.daily_digest?.enabled)){
  const row = body.split("\n").find(line=>line.startsWith(name+" | "));
  const fields = row?.split(" | ") ?? [];
  const date = fields[1];
  if(!date || !Number.isFinite(Date.parse(date+"Z")) || chicago(date+"Z") !== today) problems.push(name+" has no verified search today.");
  if(fields[2]?.includes("Failed")) problems.push(name+" reports a failed search or publication.");
  const oldest=fields[4]?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  if(oldest && Date.parse(today)-Date.parse(oldest)>3*86400000) problems.push(name+" has queued evidence from "+oldest+".");
}
for(const file of ["daily-digest.yml","digest-reconcile.yml","update.yml"]){
  const path="/actions/workflows/"+file;
  const workflow=request(path);
  const latest=request(path+"/runs?branch=main&per_page=1").workflow_runs[0];
  if(workflow.state!=="active") problems.push(file+" is disabled.");
  if(!latest || (file==="daily-digest.yml" && chicago(latest.created_at)!==today) ||
    (file==="digest-reconcile.yml" && Date.now()-Date.parse(latest.created_at)>2*3600000) ||
    (file==="update.yml" && Date.now()-Date.parse(latest.created_at)>26*3600000) ||
    (latest.status==="completed" && latest.conclusion!=="success"))
    problems.push("Check ["+file+"]("+url+path+").");
}
if(problems.length){
  const marker="<!-- steward:health-"+today+" -->";
  const since=new Date(Date.now()-86400000).toISOString();
  if(!request(issue+"/comments?per_page=100&since="+since).some(c=>c.user.login==="github-actions[bot]" && c.body.includes(marker))){
    const alert=["@hrwatts Steward morning health check", ...problems.map(p=>"- "+p),
      "[Inspect runs and retry failed dates]("+url+"/actions/workflows/daily-digest.yml)",marker].join("\n");
    execFileSync("gh",["api",base+issue+"/comments","-f","body="+alert],{stdio:"ignore"});
  }
  console.error(problems.join("\n"));
  process.exitCode=1;
}
