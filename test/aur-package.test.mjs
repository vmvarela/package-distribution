import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { renderAur, inspectAur } from "../scripts/aur-package.mjs";
import { sha256 } from "../scripts/apt-publish.mjs";
import { validateCatalog } from "../scripts/validate-catalog.mjs";

const plan={version:"1.2.3",catalog:{schema_version:1,project:"widget",repo:"example/widget",checksums:"sha256sums.txt",channels:{aur:{
 repo:"example/distributor",package:"widget",description:"Widget's tool $(false)",license:"MIT AND LGPL-2.1-or-later",author:"Example <example@example.com>",architectures:["x86_64"],assets:{x86_64:"widget-linux-amd64"},manpage:"widget.1.gz",
}},native_files:{licenses:["NOTICE"],common:["source.tar.gz"],by_asset:{"widget-linux-amd64":["relink.o"]}}}};
test("stage exact assets and safe PKGBUILD syntax",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"aur-fixture-"));
 try{
  let sums="";
  for(const name of ["LICENSE","NOTICE","source.tar.gz","relink.o","widget-linux-amd64","widget.1.gz"]){await writeFile(join(dir,name),name);sums+=sha256(name)+"  "+name+"\n";}
  await writeFile(join(dir,"sha256sums.txt"),sums);
  assert.deepEqual(validateCatalog(plan.catalog),[]);
  const a=await renderAur(plan,dir);assert.equal(a,await renderAur(plan,dir));
  await writeFile(join(dir,"PKGBUILD"),a);
  assert.equal(spawnSync("bash",["-n",join(dir,"PKGBUILD")]).status,0);
  assert.match(a,/^options=\('!strip' '!debug' 'docs' 'staticlibs' '!zipman'\)$/m);
  assert.match(a,/usr\/share\/doc\/widget\/relink\.o/);
  assert.match(a,/usr\/share\/licenses\/widget\/NOTICE/);
  assert.match(a,/usr\/share\/man\/man1\/widget\.1\.gz/);
  const check=spawnSync("bash",["-c",'source "$1"; printf "%s" "$pkgdesc"',"bash",join(dir,"PKGBUILD")],{encoding:"utf8"});
  assert.equal(check.stdout,plan.catalog.channels.aur.description);
  await writeFile(join(dir,"relink.o"),"tampered");
  await assert.rejects(renderAur(plan,dir),/checksum mismatch/);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test("AUR absent, exact no-op, reviewed previous version, conflict",async()=>{
 const prior="pkgver=1.2.2\n",want="pkgver=1.2.3\n", p=structuredClone(plan);
 const fetcher=body=>async()=>new Response(body,body===null?{status:404}:{status:200});
 assert.deepEqual(await inspectAur(p,want,fetcher(null)),{complete:false,previous:"absent"});
 assert.deepEqual(await inspectAur(p,want,fetcher(want)),{complete:true});
 await assert.rejects(inspectAur(p,want,fetcher(prior)),/needs reviewed/);
 p.catalog.channels.aur.previous_sha256=sha256(prior);
 assert.deepEqual(await inspectAur(p,want,fetcher(prior)),{complete:false,previous:sha256(prior)});
 await assert.rejects(inspectAur(p,want,fetcher(want+"changed")),/version conflicts/);
 delete p.catalog.channels.aur.previous_sha256;
 assert.deepEqual(await inspectAur(p,want,fetcher(prior),()=>({schema_version:1,project:"widget",source:"example/widget",channel:"aur",registry:"widget",version:"1.2.2",digest:"sha256:"+sha256(prior)})),{complete:false,previous:sha256(prior)});
});
