import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { sha256 } from "../scripts/apt-publish.mjs";
import { publishLocalRegistry } from "../scripts/local-native.mjs";

test("local npm plan, publish, and retry use the same staged package, no dispatch", async t => {
  const root=await mkdtemp(join(tmpdir(),"local-native-test-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const plan={catalog:{schema_version:1,project:"widget",repo:"owner/widget",checksums:"sha256sums.txt",channels:{
    npm:{repo:"owner/widget",package:"widget",assets:{"linux-x64":"widget-linux-amd64"},architectures:["linux-x64"],description:"Fixture",license:"MIT"}
  }},channel:"npm",version:"1.2.3",track:"stable",checksumSHA256:"a".repeat(64),catalogSHA256:"b".repeat(64)};
  let remote=null,publishes=0;
  const opts={
    registryFetch:async()=>new Response(null,{status:404}),
    download:async()=>{const d=await mkdtemp(join(tmpdir(),"source-"));let sums="";for(const [n,b] of [["widget-linux-amd64","fixture"],["LICENSE","MIT"]]){await writeFile(join(d,n),b);sums+=sha256(b)+"  "+n+"\n";}await writeFile(join(d,"sha256sums.txt"),sums);return d;},
    execute:(exe,args,env)=>{
      assert.equal(exe,"npm");
      if(args[0]==="pack"){const r=spawnSync(exe,args,{env:{...process.env,...env},encoding:"utf8"});assert.equal(r.status,0,r.stderr);}
      else {assert.equal(args[0],"publish");assert.ok(args.includes("--registry=https://registry.npmjs.org"));publishes++;remote="published";}
    },
    inspect:async(_,__,___,expected)=>{if(remote==="published"){remote=expected.digest;return true;}if(remote===null)return false;if(remote!==expected.digest)throw new Error("conflict");return true;},
  };
  assert.equal(await publishLocalRegistry(plan,"plan",root,opts),"pending");
  assert.equal(publishes,0);
  await assert.rejects(publishLocalRegistry(plan,"plan",root,{...opts,registryFetch:async()=>Response.json({"dist-tags":{latest:"2.0.0"}})}),/downgrade/);
  assert.equal(await publishLocalRegistry(plan,"apply",root,opts),"recorded");
  assert.equal(await publishLocalRegistry(plan,"apply",root,opts),"recorded");
  assert.equal(await publishLocalRegistry(plan,"status",root,opts),"recorded");
  assert.equal(publishes,1);
  assert.equal(JSON.parse(await readFile(join(root,"npm/widget/1.2.3.json"),"utf8")).digest,remote);
  remote=null;
  await assert.rejects(publishLocalRegistry(plan,"apply",root,opts),/missing or changed/);
  assert.equal(publishes,1);
  await assert.rejects(publishLocalRegistry({...plan,version:"1.2.3-rc.1",track:"testing"},"apply",root,opts),/invalid local/);
});

test("local PyPI resumes a partial upload without replacing any verified wheel", async t => {
  const root=await mkdtemp(join(tmpdir(),"local-pypi-test-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const plan={catalog:{schema_version:1,project:"widget",repo:"owner/widget",checksums:"sha256sums.txt",channels:{
    pypi:{repo:"owner/widget",package:"widget",assets:{"win_amd64":"widget-windows-amd64.exe"},architectures:["win_amd64"],description:"Fixture",license:"MIT"}
  }},channel:"pypi",version:"1.2.3",track:"stable",checksumSHA256:"a".repeat(64),catalogSHA256:"b".repeat(64)};
  let uploads=0,complete=false;
  const opts={registryFetch:async()=>new Response(null,{status:404}),download:()=>mkdtemp(join(tmpdir(),"source-")),make:async({out})=>{await mkdir(out);await writeFile(join(out,"one.whl"),"one");await writeFile(join(out,"two.whl"),"two");},
    execute:(exe,args)=>{assert.equal(exe,process.env.PYTHON||"python3");assert.ok(args.includes("--skip-existing"));assert.ok(args.includes("--repository-url=https://upload.pypi.org/legacy/"));uploads++;complete=true;},
    inspect:async(_,__,___,expected)=>{assert.equal(expected.files["one.whl"],sha256("one"));return complete;}
  };
  assert.equal(await publishLocalRegistry(plan,"status",root,opts),"pending");
  assert.equal(await publishLocalRegistry(plan,"apply",root,opts),"recorded");
  assert.equal(await publishLocalRegistry(plan,"apply",root,opts),"recorded");
  assert.equal(uploads,1);
});

test("local AUR uses the existing PKGBUILD renderer and non-forced SSH push",async t=>{
  const root=await mkdtemp(join(tmpdir(),"local-aur-test-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const plan={catalog:{schema_version:1,project:"widget",repo:"owner/widget",checksums:"sha256sums.txt",channels:{
    aur:{repo:"owner/widget",package:"widget",assets:{x86_64:"widget-linux-amd64"},architectures:["x86_64"],description:"Fixture",license:"MIT",author:"Fixture <fixture@example.org>"}
  }},channel:"aur",version:"1.2.3",track:"stable",checksumSHA256:"a".repeat(64),catalogSHA256:"b".repeat(64)};
  const calls=[];let remote=null,repo;
  const opts={download:async()=>{const d=await mkdtemp(join(tmpdir(),"source-"));let sums="";for(const [n,b] of [["widget-linux-amd64","fixture"],["LICENSE","MIT"]]){await writeFile(join(d,n),b);sums+=sha256(b)+"  "+n+"\n";}await writeFile(join(d,"sha256sums.txt"),sums);return d;},
    aurFetch:async()=>remote?new Response(remote):new Response(null,{status:404}),
    execute:(exe,args)=>{calls.push([exe,...args]);if(exe==="git"&&args[0]==="clone"){repo=args[2];const r=spawnSync("mkdir",["-p",repo]);assert.equal(r.status,0);}if(exe==="docker")return "pkgbase = widget";if(args.includes("ls-remote"))return "";if(args.includes("push")){assert.ok(!args.includes("--force"));remote=spawnSync("cat",[join(repo,"PKGBUILD")],{encoding:"utf8"}).stdout;}},
  };
  assert.equal(await publishLocalRegistry(plan,"plan",root,opts),"pending");
  assert.equal(calls.length,0);
  assert.equal(await publishLocalRegistry(plan,"apply",root,opts),"recorded");
  assert.equal(await publishLocalRegistry(plan,"apply",root,opts),"recorded");
  assert.equal(calls.filter(c=>c.includes("push")).length,1);
});
