import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir,mkdtemp,readFile,writeFile,rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { sha256 } from "../scripts/apt-publish.mjs";
import { publishLocalReceiver } from "../scripts/local-receiver.mjs";

for(const channel of ["scoop","nix"])test("local "+channel+" reconciles a real Git repository without workflow dispatch",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"local-receiver-test-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const env={...process.env,GIT_AUTHOR_NAME:"Fixture",GIT_AUTHOR_EMAIL:"fixture@example.org",GIT_COMMITTER_NAME:"Fixture",GIT_COMMITTER_EMAIL:"fixture@example.org"};
  const run=(cmd,args,extra={},capture=false)=>{const r=spawnSync(cmd,args,{encoding:"utf8",env:{...env,...extra}});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
  const bare=join(dir,"remote.git"),initial=join(dir,"initial");
  run("git",["init","--bare","--initial-branch=master",bare]);run("git",["clone",bare,initial]);
  await writeFile(join(initial,"README.md"),"Fixture repository\n");
  run("git",["-C",initial,"add","README.md"]);run("git",["-C",initial,"commit","-m","Initial"]);run("git",["-C",initial,"push","origin","master"]);
  const asset=channel==="scoop"?"widget-windows-amd64.exe":"widget-linux-amd64",arch=channel==="scoop"?"64bit":"x86_64-linux",bytes="fixture executable";
  const plan={catalog:{schema_version:1,project:"widget",repo:"owner/widget",checksums:"sha256sums.txt",channels:{
    [channel]:{repo:"owner/receiver",package:"widget",assets:{[arch]:asset},architectures:[arch],...(channel==="scoop"?{description:"Fixture",license:"MIT"}:{})}
  }},channel,version:"1.2.3",track:"stable",checksumSHA256:"a".repeat(64),catalogSHA256:"b".repeat(64),expected:{[arch]:sha256(bytes)}};
  let pushes=0;
  const opts={run:(cmd,args,extra,capture)=>{
    if(cmd==="gh"){assert.deepEqual(args.slice(0,3),["repo","clone","owner/receiver"]);return run("git",["clone","file://"+bare,args[3]],extra,capture);}
    if(cmd==="git"&&args.includes("push"))pushes++;
    return run(cmd,args,extra,capture);
  },download:async()=>{const d=await mkdtemp(join(tmpdir(),"receiver-source-"));await writeFile(join(d,asset),bytes);await writeFile(join(d,"sha256sums.txt"),sha256(bytes)+"  "+asset+"\n");return d;}};
  assert.equal(await publishLocalReceiver(plan,"plan",opts),"pending");
  assert.equal(await publishLocalReceiver(plan,"apply",opts),"recorded");
  assert.equal(await publishLocalReceiver(plan,"status",opts),"recorded");
  assert.equal(await publishLocalReceiver(plan,"apply",opts),"recorded");
  assert.equal(pushes,1);
  assert.equal(JSON.parse(run("git",["--git-dir",bare,"show","master:state/widget/state.json"])).source_repo,"owner/widget");
  await assert.rejects(publishLocalReceiver({...plan,expected:{[arch]:"c".repeat(64)}},"apply",opts),/conflicts/);
});

test("signed publication pushes state and site atomically, then confirms exact pending request",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"local-pages-test-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const env={...process.env,GIT_AUTHOR_NAME:"Fixture",GIT_AUTHOR_EMAIL:"fixture@example.org",GIT_COMMITTER_NAME:"Fixture",GIT_COMMITTER_EMAIL:"fixture@example.org"};
  const exec=(cmd,args,extra={})=>{const r=spawnSync(cmd,args,{encoding:"utf8",env:{...env,...extra}});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
  const bare=join(dir,"remote.git"),initial=join(dir,"initial");
  exec("git",["init","--bare","--initial-branch=master",bare]);exec("git",["clone",bare,initial]);
  await writeFile(join(initial,"README.md"),"Keep me\n");exec("git",["-C",initial,"add","README.md"]);exec("git",["-C",initial,"commit","-m","Initial"]);exec("git",["-C",initial,"push","origin","master"]);
  exec("git",["-C",initial,"branch","gh-pages"]);exec("git",["-C",initial,"push","origin","gh-pages"]);
  const asset="widget_1.2.3_amd64.deb",digest=sha256("fixture");
  const plan={catalog:{schema_version:1,project:"widget",repo:"owner/widget",checksums:"sha256sums.txt",channels:{
    apt:{repo:"owner/receiver",package:"widget",assets:{amd64:"widget_{version}_amd64.deb"},architectures:["amd64"]}
  }},channel:"apt",version:"1.2.3",track:"stable",checksumSHA256:"a".repeat(64),catalogSHA256:"b".repeat(64),expected:{amd64:digest}};
  let atomic=0,confirm=0,builds=0,live=false;
  const opts={run:(cmd,args,extra,capture)=>{
    if(cmd==="gh"){if(args[0]==="api")return JSON.stringify({build_type:"legacy",source:{branch:"gh-pages",path:"/"},html_url:"https://owner.github.io/receiver/"});return exec("git",["clone","file://"+bare,args[3]]);}
    if(cmd==="git"&&args.includes("--atomic"))atomic++;
    if(cmd==="bash"&&args[0].endsWith("verify-live-receiver.sh")){confirm++;return "";}
    return exec(cmd,args,extra);
  },fetcher:async url=>{
    if(!live)return new Response(null,{status:404});
    const path=url.split("/receiver/")[1];const r=spawnSync("git",["--git-dir",bare,"show","gh-pages:"+path]);return r.status===0?new Response(r.stdout):new Response(null,{status:404});
  },download:()=>mkdtemp(join(tmpdir(),"signed-source-")),signedBuilder:async()=>{}};
  // Mock only native signing and final installation, not git promotion/markers.
  opts.signedBuilder=(channel,work)=>{
    builds++;
    const out=join(work,"candidate"),pkg=join(out+".state","widget");
    exec("mkdir",["-p",join(out,"dists","stable"),pkg]);
    for(const name of ["InRelease","Release","Release.gpg"])exec("sh",["-c",'printf fixture > "$1"',"sh",join(out,"dists","stable",name)]);
    exec("sh",["-c",'printf fixture-key > "$1"',"sh",join(out,"key.asc")]);
    exec("sh",["-c",'printf "%s" "$1" > "$2"',"sh",JSON.stringify({schema_version:1,package:"widget",source_repo:"owner/widget",version:"1.2.3",architectures:{amd64:[{version:"1.2.3",sha256:digest,asset}]}}),join(pkg,"state.json")]);
  };
  assert.equal(await publishLocalReceiver(plan,"apply",opts),"pending");
  assert.equal(atomic,1);assert.equal(builds,1);
  assert.equal(await publishLocalReceiver(plan,"status",opts),"pending");
  await assert.rejects(publishLocalReceiver({...plan,version:"1.2.4"},"apply",opts),/another Pages deployment/);
  assert.equal(exec("git",["--git-dir",bare,"show","gh-pages:README.md"]),"Keep me");
  live=true;
  assert.equal(await publishLocalReceiver(plan,"apply",opts),"recorded");
  assert.equal(confirm,1);assert.equal(builds,1);assert.equal(atomic,1);
  assert.equal(await publishLocalReceiver(plan,"status",opts),"recorded");
});
