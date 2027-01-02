// Local registry execution. Reuse the verified staging and registry checks
// used by the hosted publisher; credentials are supplied by the local tools.
import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile, mkdtemp, rm, readdir, copyFile, link } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { validateCatalog } from "./validate-catalog.mjs";
import { downloadVerifiedRelease } from "./receiver-v2.mjs";
import { stage } from "./native-package.mjs";
import { expectedArtifacts, inspectRegistry } from "./native-registry.mjs";
import { priorReceipt } from "./native-ownership.mjs";
import { renderAur, inspectAur } from "./aur-package.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
const canonical = v => Array.isArray(v)?v.map(canonical):v&&typeof v==="object"?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const same = (a,b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const preview = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-(alpha|beta|rc)\.(0|[1-9][0-9]*)$/;
const stable = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

export function validateLocalPlan(plan) {
  const { catalog, channel, version, track, checksumSHA256, catalogSHA256 } = plan;
  if (!["npm","pypi","aur","oci"].includes(channel) ||
      (track === "stable" ? !stable.test(version) : channel!=="oci" || !preview.test(version) || (version.includes("-alpha.") ? track!=="unstable" : track!=="testing")) ||
      !/^[0-9a-f]{64}$/.test(checksumSHA256) || !/^[0-9a-f]{64}$/.test(catalogSHA256) ||
      Object.keys(catalog.channels).length !== 1 || !catalog.channels[channel] ||
      validateCatalog(catalog).length) throw new Error("invalid local registry plan");
}

function run(cmd,args,env={},capture=false) {
  const result=spawnSync(cmd,args,{stdio:capture?["ignore","pipe","pipe"]:"inherit",encoding:"utf8",env:{...process.env,...env}});
  if(result.error || result.status!==0) throw new Error(cmd+" failed: "+(result.error?.message ?? result.stderr ?? result.status));
  return result.stdout?.trim();
}

async function saveExact(path,value) {
  const dir=dirname(path);
  await mkdir(dir,{recursive:true,mode:0o700});
  const temp=await mkdtemp(join(dir,".receipt-"));
  try {
    await writeFile(join(temp,"state.json"),JSON.stringify(value,null,2)+"\n",{mode:0o600});
    try { await link(join(temp,"state.json"),path); }
    catch(e) { if(e.code!=="EEXIST" || !same(JSON.parse(await readFile(path,"utf8")),value)) throw e; }
  } finally { await rm(temp,{recursive:true,force:true}); }
}

const record=(root,receipt)=>saveExact(join(root,receipt.channel,receipt.project,receipt.version+".json"),receipt);
async function claim(root,plan,registry,command) {
  const name=plan.channel==="pypi"?registry.toLowerCase().replace(/[-_.]+/g,"-"):registry.toLowerCase();
  const path=join(root,".identities",hash(plan.channel+"/"+name)+".json");
  const want={project:plan.catalog.project,source:plan.catalog.repo.toLowerCase(),channel:plan.channel,registry:name};
  const prior=await readFile(path,"utf8").then(JSON.parse).catch(e=>{if(e.code==="ENOENT")return null;throw e;});
  if(prior&&!same(prior,want))throw new Error("local registry identity belongs to another source");
  if(command==="apply")await saveExact(path,want);
}
const compare=(a,b)=>{if(!stable.test(a)||!stable.test(b))throw new Error("existing registry version needs review");const x=a.split(".").map(BigInt),y=b.split(".").map(BigInt);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]>y[i]?1:-1;return 0;};
async function assertLatest(channel,name,version,fetcher){
  const u=channel==="npm"?"https://registry.npmjs.org/"+encodeURIComponent(name):"https://pypi.org/pypi/"+encodeURIComponent(name)+"/json";
  const response=await fetcher(u,{headers:{Accept:channel==="npm"?"application/vnd.npm.install-v1+json":"application/json"}});
  if(response.status===404)return;
  if(!response.ok)throw new Error("registry latest lookup failed");
  const data=await response.json();
  const latest=channel==="npm"?data["dist-tags"]?.latest:data.info?.version;
  if(latest&&compare(latest,version)>0)throw new Error("refusing to downgrade existing registry version");
}

// A local state directory is a receipt ledger, not the source of truth.
// A receipt is only written after an exact registry byte check.
export async function publishLocalRegistry(plan, command, root, { download=downloadVerifiedRelease, make=stage, execute=run, inspect=inspectRegistry, aurFetch=fetch, registryFetch=fetch, delay=ms=>new Promise(r=>setTimeout(r,ms)) }={}) {
  validateLocalPlan(plan);
  if(!["plan","status","apply"].includes(command)) throw new Error("invalid local operation");
  const {catalog,channel,version,track,checksumSHA256,catalogSHA256}=plan;
  const registry=channel==="oci"?catalog.channels.oci.repo.toLowerCase():catalog.channels[channel].package;
  const prior=await priorReceipt(plan,join(root,channel));
  await claim(root,plan,registry,"plan");
  const workspace=await mkdtemp(join(tmpdir(),"gh-distribute-"));
  let source;
  try {
    source=await download(plan,channel);
    const candidate=join(workspace,"candidate");
    if(channel==="aur") {
      const bytes=await renderAur(plan,source);
      await mkdir(candidate);
      await writeFile(join(candidate,"PKGBUILD"),bytes);
      const lookup=async v=>{if(!stable.test(v))return null;return readFile(join(root,"aur",catalog.project,v+".json"),"utf8").then(JSON.parse).catch(e=>{if(e.code==="ENOENT")return null;throw e;});};
      let state=await inspectAur(plan,Buffer.from(bytes),aurFetch,lookup);
      const digest="sha256:"+hash(bytes);
      if(prior&&(!state.complete||prior.digest!==digest))throw new Error("recorded AUR publication missing or changed");
      if(command!=="apply")return state.complete?"recorded":"pending";
      await claim(root,plan,registry,"apply");
      if(!state.complete) {
        const repo=join(workspace,"aur");
        execute("git",["clone","ssh://aur@aur.archlinux.org/"+registry+".git",repo]);
        const old=await readFile(join(repo,"PKGBUILD")).catch(e=>{if(e.code==="ENOENT")return null;throw e;});
        const expected=state.previous;
        if(expected==="absent"?old!==null||execute("git",["-C",repo,"ls-remote","--heads","origin"],{},true)!=="":!old||hash(old)!==expected)throw new Error("AUR repository changed before publication");
        const srcinfo=execute("docker",["run","--rm","--platform","linux/amd64","-v",candidate+":/work:ro","archlinux:base-devel","bash","-euc","useradd -m builder; cd /work; runuser -u builder -- makepkg --printsrcinfo"],{},true);
        if(!srcinfo?.includes("pkgbase = "+registry))throw new Error("invalid generated .SRCINFO");
        await copyFile(join(candidate,"PKGBUILD"),join(repo,"PKGBUILD"));
        await writeFile(join(repo,".SRCINFO"),srcinfo+"\n");
        execute("git",["-C",repo,"add","PKGBUILD",".SRCINFO"]);
        const [,name,email]=catalog.channels.aur.author.match(/^(.+) <([^<>\s]+@[^<>\s]+)>$/);
        execute("git",["-C",repo,"-c","user.name="+name,"-c","user.email="+email,"commit","-m","Distribute "+registry+" "+version]);
        execute("git",["-C",repo,"push","origin","HEAD:master"]);
        for(let i=0;i<4;i++){try{state=await inspectAur(plan,Buffer.from(bytes),aurFetch,lookup);if(state.complete)break;}catch(e){if(i===3)throw e;}if(i<3)await delay(5000);}
        if(!state.complete)throw new Error("AUR publication not verified");
      }
      await record(root,{schema_version:1,project:catalog.project,source:catalog.repo,channel,registry,version,track,checksums_sha256:checksumSHA256,catalog_sha256:catalogSHA256,digest});
      return "recorded";
    }
    process.env.SOURCE_DATE_EPOCH="315532800";
    if(channel==="pypi")process.env.PYTHON??="python3";
    await make({catalog,channelName:channel,version,sourceDir:source,out:candidate,licensePath:join(source,"LICENSE")});
    if(channel==="oci") {
      if(prior)await writeFile(join(workspace,"prior.json"),JSON.stringify(prior));
      const output=join(workspace,"oci-output");
      if(command==="apply")await claim(root,plan,registry,"apply");
      const script=new URL("./native-oci-publish.mjs",import.meta.url);
      execute("node",[fileURLToPath(script),candidate,join(workspace,"prior.json"),command==="apply"?"--local":"--check"],{GITHUB_OUTPUT:output,DISTRIBUTION_CHECKSUMS_SHA256:checksumSHA256,DISTRIBUTION_CATALOG_SHA256:catalogSHA256});
      const result=await readFile(output,"utf8");
      if(result.includes("pending=true"))return "pending";
      const digest=result.match(/^digest=(sha256:[0-9a-f]{64})$/m)?.[1];
      if(!digest)throw new Error("OCI publication not verified");
      if(command==="apply")await record(root,{schema_version:1,project:catalog.project,source:catalog.repo,channel,registry,version,track,checksums_sha256:checksumSHA256,catalog_sha256:catalogSHA256,digest});
      return "recorded";
    }
    if(channel==="npm") execute("npm",["pack",candidate,"--ignore-scripts","--pack-destination",workspace],{SOURCE_DATE_EPOCH:"315532800"});
    const expected=await expectedArtifacts(channel,workspace);
    let complete=await inspect(channel,registry,version,expected);
    if(prior&&(!complete||(channel==="npm"?prior.digest!==expected.digest:!same(prior.files,expected.files)))) throw new Error("recorded registry publication missing or changed");
    if(!complete) await assertLatest(channel,registry,version,registryFetch);
    if(command!=="apply") return complete?"recorded":"pending";
    await claim(root,plan,registry,"apply");
    if(!complete) {
      if(channel==="npm") {
        const tarballs=(await readdir(workspace)).filter(n=>n.endsWith(".tgz"));
        execute("npm",["publish",join(workspace,tarballs[0]),"--ignore-scripts","--access","public","--registry=https://registry.npmjs.org"]);
      } else {
        const wheels=(await readdir(candidate)).filter(n=>n.endsWith(".whl")).map(n=>join(candidate,n));
        execute(process.env.PYTHON||"python3",["-m","twine","upload","--repository-url=https://upload.pypi.org/legacy/","--skip-existing",...wheels]);
      }
      for(let attempt=0;!complete&&attempt<4;attempt++) {
        if(attempt) await delay(5000);
        complete=await inspect(channel,registry,version,expected);
      }
      if(!complete) throw new Error("registry publication not verified");
    }
    await record(root,{schema_version:1,project:catalog.project,source:catalog.repo,channel,registry,version,track,checksums_sha256:checksumSHA256,catalog_sha256:catalogSHA256,...expected});
    return "recorded";
  } finally {
    await rm(workspace,{recursive:true,force:true});
    if(source) await rm(source,{recursive:true,force:true});
  }
}

if(import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [command,planPath,root,output]=process.argv.slice(2);
  const plan=JSON.parse(await readFile(planPath,"utf8"));
  if(typeof plan.catalog!=="string"||hash(plan.catalog)!==plan.catalogSHA256)throw new Error("local catalog hash mismatch");
  plan.catalog=JSON.parse(plan.catalog);
  publishLocalRegistry(plan,command,root)
    .then(state=>writeFile(output,state+"\n",{flag:"wx"}))
    .catch(e=>{console.error(e.message);process.exitCode=1;});
}
