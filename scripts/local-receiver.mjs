// Local repository promotion. The same verified publishers build candidates;
// git is the transport and Pages serves an already-generated signed site.
import { readFile, mkdir, writeFile, mkdtemp, rm, cp, readdir, copyFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateCatalog } from "./validate-catalog.mjs";
import { downloadVerifiedRelease } from "./receiver-v2.mjs";
import { assertPending, enrollSource, verifyManifest, verifyPages, verifyLegacyIndex, writePagesMarker } from "./receiver-state.mjs";
const scriptDir=dirname(fileURLToPath(import.meta.url));
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const signed=new Set(["apt","rpm","apk"]);
const names=new Set([...signed,"nix","scoop"]);
const versionPattern=/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const read=path=>readFile(path).catch(e=>{if(e.code==="ENOENT")return null;throw e;});
const json=async path=>{const b=await read(path);return b?JSON.parse(b):null;};
const compare=(a,b)=>{if(!versionPattern.test(a)||!versionPattern.test(b))throw new Error("invalid recorded version");const x=a.split(".").map(BigInt),y=b.split(".").map(BigInt);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]>y[i]?1:-1;return 0;};

function execute(cmd,args,env={},capture=false){
  const r=spawnSync(cmd,args,{encoding:"utf8",stdio:capture?["ignore","pipe","pipe"]:"inherit",env:{...process.env,...env}});
  if(r.error||r.status!==0)throw new Error(cmd+" failed: "+(r.error?.message??r.stderr??r.status));
  return r.stdout?.trim();
}
function validate(plan){
  const {catalog,channel,version,track,checksumSHA256,catalogSHA256,expected}=plan;
  if(!names.has(channel)||track!=="stable"||!versionPattern.test(version)||validateCatalog(catalog).length||
    Object.keys(catalog.channels).length!==1||!catalog.channels[channel]||!/^[a-f0-9]{64}$/.test(checksumSHA256)||!/^[a-f0-9]{64}$/.test(catalogSHA256)||
    Object.keys(expected??{}).sort().join()!==Object.keys(catalog.channels[channel].assets).sort().join()||Object.values(expected).some(h=>!/^[a-f0-9]{64}$/.test(h)))throw new Error("invalid local receiver plan");
}
const keyFile=channel=>({apt:"key.gpg",rpm:"RPM-GPG-KEY-vmvarela",apk:"vmvarela.rsa.pub"})[channel];
function makeSigned(channel,work,source,force,version){
  if(process.platform==="win32")throw new Error("signed local receivers require a Linux or macOS shell with Docker");
  const env={LOCAL_UID:String(process.getuid()),LOCAL_GID:String(process.getgid()),FORCE:force?"yes":"no",VERSION:version};
  const apk=channel==="apk";
  const required=apk?["APK_SIGNING_KEY","APK_SIGNING_KEY_PUB"]:["GPG_SIGNING_KEY","GPG_KEY_ID"];
  for(const name of required)if(!process.env[name])throw new Error("missing local signing credential: "+name);
  const image=apk?"alpine:3.24":channel==="rpm"?"fedora:44":"debian:trixie-slim";
  const install=apk?"apk add --no-cache nodejs apk-tools abuild openssl tar":channel==="rpm"?"dnf install -y nodejs rpm createrepo_c gnupg2 && ln -sf /usr/bin/gpg /usr/bin/gpg2":"apt-get update -qq && apt-get install -y --no-install-recommends nodejs dpkg-dev gnupg";
  // Mount only temporary state and verified source; never mount the host home or Docker socket.
  const sh=install+"; "+(apk?"":"printf '%s\\n' \"$GPG_SIGNING_KEY\" | gpg --batch --import; ")+
    'set -- --catalog /work/catalog.json --version "$VERSION" --source /source --out /work/candidate --state /work/repo/state; if [ "$FORCE" = yes ]; then set -- "$@" --force; fi; '+
    (channel==="apt"?'set -- "$@" --release-date "$(date -u +%F)"; ':'')+
    'node /publisher/'+channel+'-publish.mjs "$@"; if [ -e /work/candidate ]; then chown -R "$LOCAL_UID:$LOCAL_GID" /work/candidate /work/candidate.state; fi';
  execute("docker",["run","--rm",...required.flatMap(k=>["-e",k]),"-e","VERSION","-e","FORCE","-e","LOCAL_UID","-e","LOCAL_GID","-v",work+":/work","-v",source+":/source:ro","-v",scriptDir+":/publisher:ro",image,"sh","-ec",sh],env);
}

export async function publishLocalReceiver(plan,command,{run=execute,download=downloadVerifiedRelease,fetcher=fetch,signedBuilder=makeSigned}={}){
  validate(plan);
  if(!["plan","status","apply"].includes(command))throw new Error("invalid local operation");
  const {catalog,channel,version,track,checksumSHA256,catalogSHA256,expected}=plan;
  const {repo:target,package:pkg}=catalog.channels[channel];
  const work=await mkdtemp(join(tmpdir(),"gh-distribute-receiver-")),repo=join(work,"repo"),state=join(repo,"state"),out=join(work,"candidate");
  let source;
  const git=(args,capture=false,dir=repo)=>run("git",["-C",dir,...args],{},capture);
  const commit=(dir,message)=>{if(git(["diff","--cached","--name-only"],true,dir))git(["commit","-m",message],false,dir);};
  try{
    run("gh",["repo","clone",target,repo,"--","--depth","1"]);
    const branch=git(["branch","--show-current"],true);
    if(!branch)throw new Error("receiver has no default branch; initialize it first");
    let base,siteBranch;
    if(signed.has(channel)){
      const pages=JSON.parse(run("gh",["api","repos/"+target+"/pages"],{},true));
      if(pages.build_type!=="legacy"||pages.source?.path!=="/"||!pages.source.branch||pages.source.branch===branch)throw new Error("configure a dedicated Pages publishing branch before local distribution");
      siteBranch=pages.source.branch;
      const [owner,name]=target.toLowerCase().split("/");
      base="https://"+owner+".github.io/"+name;
      if(pages.html_url?.replace(/\/$/,"")!==base)throw new Error("unexpected Pages URL");
    }
    const request={package:catalog.project,version,track,channel,catalog_sha256:catalogSHA256,checksums_sha256:checksumSHA256};
    const pending=await assertPending(state,request);
    if(pending){
      if(!signed.has(channel))throw new Error("unexpected pending receiver state");
      if(command!=="apply")return "pending";
      // Atomic state/site push has already happened. Never rebuild a pending
      // request, or replace its signed bytes; wait for Pages and verify.
      await verifyPages(state,base,fetcher);
      run("bash",[join(scriptDir,"verify-live-receiver.sh"),channel],{BASE_URL:base,PACKAGE:pkg,VERSION:version,DOCKER_DEFAULT_PLATFORM:"linux/amd64"});
      await rm(join(state,".pending.json"));
      git(["add","state"]);commit(repo,"Confirm Pages deployment");git(["push","origin","HEAD:refs/heads/"+branch]);
      return "recorded";
    }
    let force=false;
    const record=await json(join(state,pkg,"state.json"));
    if(record&&(record.schema_version!==1||record.package!==pkg||compare(record.version,version)>0))throw new Error("invalid receiver state or downgrade");
    if(signed.has(channel)){
      force=await verifyPages(state,base,fetcher)===true;
      if(force)await verifyLegacyIndex(channel,state,base,fetcher);
    }else{
      const path=join(repo,channel==="nix"?"pkgs/"+pkg+"/versions.json":"bucket/"+pkg+".json");
      if(!record&&await read(path))throw new Error("unowned existing manifest; review receiver state");
      await verifyManifest(repo,catalog,channel);
    }
    if(record&&!record.source_repo){
      const workflow=(await read(join(repo,".github/workflows/update.yml")))?.toString()??"";
      const pin=workflow.match(/^\s*LEGACY_CATALOG_SHA:\s*([a-f0-9]{40})\s*$/m)?.[1]??workflow.match(/^\s*PACKAGE_DISTRIBUTION_SHA:\s*([a-f0-9]{40})\s*$/m)?.[1];
      if(!pin)throw new Error("legacy source requires reviewed enrollment");
      const legacy=join(work,"legacy");await mkdir(legacy);
      const old=run("gh",["api","repos/vmvarela/package-distribution/contents/catalog/"+catalog.project+".json?ref="+pin,"-H","Accept: application/vnd.github.raw+json"],{},true);
      await writeFile(join(legacy,catalog.project+".json"),old);
      force=await enrollSource(state,catalog,channel,legacy)||force;
    }else if(record&&record.source_repo?.toLowerCase()!==catalog.repo.toLowerCase())throw new Error("receiver belongs to another source");
    const histories=record?.[channel==="nix"?"systems":"architectures"]??{};
    let current=!!record;
    for(const [arch,digest] of Object.entries(expected)){
      const item=signed.has(channel)?histories[arch]?.[0]:histories[arch];
      if(!item){current=false;continue;}
      if(compare(item.version,version)>0||item.version===version&&item.sha256!==digest)throw new Error("receiver version conflicts");
      if(item.version!==version)current=false;
    }
    if(current&&!force)return "recorded";
    if(command!=="apply")return "pending";
    source=await download(plan,channel);
    await writeFile(join(work,"catalog.json"),JSON.stringify(catalog));
    if(signed.has(channel)){
      // VERSION is passed to the Docker child, never persisted in a repository.
      signedBuilder(channel,work,source,force,version);
      if(channel==="apt")await copyFile(join(out,"key.asc"),join(out,"key.gpg"));
      const previousKey=await fetcher(base+"/"+keyFile(channel),{cache:"no-store"});
      if(previousKey.ok&&sha(Buffer.from(await previousKey.arrayBuffer()))!==sha(await readFile(join(out,keyFile(channel)))))throw new Error("signing key differs from the published key");
      if(!previousKey.ok&&(previousKey.status!==404||record||await read(join(state,".pages.json"))||await read(join(state,".pages-enroll.json"))))throw new Error("cannot check existing signing key");
      if(channel==="apk"&&process.env.APK_SIGNING_KEY_PUB?.trim()!==(await readFile(join(out,"vmvarela.rsa.pub"),"utf8")).trim())throw new Error("APK signing public key differs from configured key");
      run("node",[join(scriptDir,"receiver-index.mjs"),channel,target,out]);
      await writePagesMarker(channel,out);
      await writeFile(join(out+".state",".pending.json"),JSON.stringify(request));
      await writeFile(join(out,".nojekyll"),"");
    }else{
      if(channel==="nix"){
        const flake=await read(join(repo,"flake.nix"));
        if(flake&&!flake.toString().includes("# gh-distribution dynamic Nix receiver"))throw new Error("migrate the existing Nix flake before publishing");
        if(!flake)await copyFile(join(scriptDir,"templates/nix-flake.nix"),join(repo,"flake.nix"));
      }
      run("node",[join(scriptDir,channel+"-publish.mjs"),"--catalog",join(work,"catalog.json"),"--version",version,"--source",source,"--out",out,"--state",state,...(force?["--force"]:[])]);
      await cp(join(out,channel==="nix"?"pkgs":"bucket"),join(repo,channel==="nix"?"pkgs":"bucket"),{recursive:true});
    }
    await rm(state,{recursive:true,force:true});await cp(out+".state",state,{recursive:true});
    git(["add","state"]);if(channel==="nix")git(["add","pkgs","flake.nix"]);if(channel==="scoop")git(["add","bucket"]);
    commit(repo,"Reconcile distribution package");
    if(!signed.has(channel)){
      git(["push","origin","HEAD:refs/heads/"+branch]);
      const head=git(["rev-parse","HEAD"],true);
      if(!git(["ls-remote","--heads","origin","refs/heads/"+branch],true).startsWith(head+"\t"))throw new Error("receiver changed after push; inspect status");
      return "recorded";
    }
    const site=join(work,"site");
    git(["fetch","--depth=1","origin","refs/heads/"+siteBranch+":refs/heads/"+siteBranch]);
    git(["worktree","add",site,siteBranch]);
    const managed=new Set([".complete",".nojekyll","index.html","distribution-state.json",...(channel==="apt"?["dists","pool","key.asc","key.gpg"]:channel==="rpm"?["packages","RPM-GPG-KEY-vmvarela","vmvarela.repo"]:["x86_64","aarch64","vmvarela.rsa.pub"])]);
    for(const entry of await readdir(out))managed.add(entry);
    for(const entry of await readdir(site))if(managed.has(entry))await rm(join(site,entry),{recursive:true,force:true});
    await cp(out,site,{recursive:true});
    git(["add","-A"],false,site);commit(site,"Publish signed package index");
    git(["push","--atomic","origin","HEAD:refs/heads/"+branch,"refs/heads/"+siteBranch+":refs/heads/"+siteBranch]);
    // Pages deployment is asynchronous; an exact re-run confirms it.
    return "pending";
  }finally{await rm(work,{recursive:true,force:true});if(source)await rm(source,{recursive:true,force:true});}
}
if(import.meta.url===pathToFileURL(process.argv[1]).href){
  const [command,planPath,,output]=process.argv.slice(2);
  const plan=JSON.parse(await readFile(planPath,"utf8"));
  if(typeof plan.catalog!=="string"||sha(plan.catalog)!==plan.catalogSHA256)throw new Error("local catalog hash mismatch");
  plan.catalog=JSON.parse(plan.catalog);
  publishLocalReceiver(plan,command).then(state=>writeFile(output,state+"\n",{flag:"wx"})).catch(e=>{console.error(e.message);process.exitCode=1;});
}
