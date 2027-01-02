// Publish a verified OCI context using the caller repository's GITHUB_TOKEN.
import { readFileSync, appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { releaseTrack } from "./apt-publish.mjs";

const context = process.argv[2], mode = process.argv[4];
const local = mode === "--local" || mode === "--check";
if (!context || (!local && (!process.env.GH_TOKEN || !process.env.GITHUB_ACTOR))) throw new Error("context, GH_TOKEN and GITHUB_ACTOR required");
const meta = JSON.parse(readFileSync(join(context, "image.json"), "utf8"));
const track = releaseTrack(meta.version);
if (!/^ghcr\.io\/[a-z0-9._-]+\/[a-z0-9._-]+$/.test(meta.image) ||
    !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(meta.repo) ||
    !Array.isArray(meta.platforms) || !meta.platforms.length ||
    meta.platforms.some(p => !["linux/amd64", "linux/arm64"].includes(p))) throw new Error("invalid image metadata");
function run(command, args, opts = {}) {
  const r = spawnSync(command, args, { stdio: "inherit", ...opts });
  if (r.error || r.status !== 0) throw new Error(`${command} failed: ${r.error?.message ?? r.status}`);
  return r.stdout?.toString().trim();
}
if (!local) run("docker", ["login", "ghcr.io", "-u", process.env.GITHUB_ACTOR, "--password-stdin"], {
  input: process.env.GH_TOKEN, stdio: ["pipe", "inherit", "inherit"],
});
const checksumBinding = process.env.DISTRIBUTION_CHECKSUMS_SHA256;
const catalogBinding = process.env.DISTRIBUTION_CATALOG_SHA256;
const bound = checksumBinding !== undefined || catalogBinding !== undefined;
if (bound && (!/^[0-9a-f]{64}$/.test(checksumBinding ?? "") || !/^[0-9a-f]{64}$/.test(catalogBinding ?? ""))) throw new Error("invalid OCI publication binding");
const tagged = `${meta.image}:${meta.version}`;

function inspectDigest(ref) {
  const result = spawnSync("docker", ["buildx", "imagetools", "inspect", ref, "--format", "{{json .Manifest}}"], { encoding: "utf8" });
  if (result.status !== 0) {
    if (/manifest unknown|not found/i.test(result.stderr ?? "") && !/denied|unauthorized|authentication/i.test(result.stderr ?? "")) return null;
    throw new Error(`registry lookup failed: ${result.stderr ?? result.error}`);
  }
  const { digest } = JSON.parse(result.stdout);
  if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? "")) throw new Error("invalid registry manifest digest");
  return digest;
}
function verifyRegistryBinding(digest) {
  const raw = run("docker", ["buildx", "imagetools", "inspect", "--raw", `${meta.image}@${digest}`], { stdio: ["ignore", "pipe", "inherit"] });
  const index=JSON.parse(raw);
  const annotations = index.annotations ?? {};
  if (annotations["io.gh-distribute.checksums-sha256"] !== checksumBinding ||
      annotations["io.gh-distribute.catalog-sha256"] !== catalogBinding) {
    throw new Error("OCI version already exists with different or unverified distribution binding");
  }
  if(!Array.isArray(index.manifests))throw new Error("OCI tag is not a platform index");
  const runnable=index.manifests.filter(m=>m.annotations?.["vnd.docker.reference.type"]!=="attestation-manifest");
  if(index.manifests.some(m=>m.annotations?.["vnd.docker.reference.type"]==="attestation-manifest"&&(m.platform?.os!=="unknown"||m.platform?.architecture!=="unknown"||!runnable.some(r=>r.digest===m.annotations?.["vnd.docker.reference.digest"]))))throw new Error("invalid OCI attestation descriptor");
  const actual=runnable.map(m=>`${m.platform?.os}/${m.platform?.architecture}`).sort();
  if(JSON.stringify(actual)!==JSON.stringify([...meta.platforms].sort()))throw new Error("OCI index contains unexpected platforms");
}

// Recover a push interrupted before its receipt without trusting annotations
// alone. Rebuild a local expected image, export both containers without
// executing either, and compare the entire filesystem and runtime config.
function verifyUnrecordedImage(digest) {
  const temp=mkdtempSync(join(tmpdir(),"oci-verify-"));
  function capture(image,platform,path){
    const id=run("docker",["create","--platform",platform,image],{stdio:["ignore","pipe","inherit"]});
    try{
      run("docker",["export","--output",path,id]);
      const raw=run("docker",["image","inspect",image],{stdio:["ignore","pipe","inherit"]});
      const {Config,Os,Architecture}=JSON.parse(raw)[0];
      if(`${Os}/${Architecture}`!==platform)throw new Error("OCI platform mismatch");
      const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==="object"?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
      return JSON.stringify(canonical(Config));
    }finally{run("docker",["rm",id]);}
  }
  try{
    run("docker",["buildx","create","--driver","docker-container","--use"]);
    for(const platform of meta.platforms){
      const remote=meta.image+"@"+digest, local="native-package:verify";
      run("docker",["pull","--platform",platform,remote]);
      run("docker",["buildx","build","--platform",platform,"--load","--tag",local,
        "--label",`org.opencontainers.image.source=https://github.com/${meta.repo}`,
        "--label",`org.opencontainers.image.version=${meta.version}`,
        "--label",`org.opencontainers.image.licenses=${meta.license}`,context]);
      const a=join(temp,"expected.tar"), b=join(temp,"remote.tar");
      if(capture(local,platform,a)!==capture(remote,platform,b))throw new Error("unrecorded OCI runtime config mismatch");
      run("python3",["-c",`import sys,tarfile,hashlib
def contents(path):
    with tarfile.open(path) as t:
        result={}
        for m in t:
            if m.name in result: raise ValueError("duplicate OCI filesystem path")
            digest=hashlib.file_digest(t.extractfile(m),"sha256").hexdigest() if m.isfile() else ""
            result[m.name]=(m.type,m.mode,m.uid,m.gid,m.linkname,digest)
        return result
if contents(sys.argv[1]) != contents(sys.argv[2]): raise SystemExit("unrecorded OCI filesystem mismatch")
`,a,b]);
    }
  }finally{rmSync(temp,{recursive:true,force:true});}
}

const priorFile=process.argv[3];
const prior=priorFile&&existsSync(priorFile)?JSON.parse(readFileSync(priorFile,"utf8")):null;
let digest = bound ? inspectDigest(tagged) : null;
if(prior&&(!bound||prior.channel!=="oci"||prior.version!==meta.version||prior.source.toLowerCase()!==meta.repo.toLowerCase()||prior.registry!==meta.image.slice(8)||prior.checksums_sha256!==checksumBinding||prior.catalog_sha256!==catalogBinding||prior.digest!==digest))throw new Error("recorded OCI tag missing or changed; no publication");
if (mode === "--check") {
  if (digest) verifyRegistryBinding(digest);
  let pending = !digest || !prior;
  if (!pending && track === "stable") {
    const latest = run("gh", ["api", `repos/${meta.repo}/releases/latest`, "--jq", ".tag_name"], { stdio: ["ignore", "pipe", "inherit"] });
    pending = latest === `v${meta.version}` && inspectDigest(`${meta.image}:latest`) !== digest;
  }
  appendFileSync(process.env.GITHUB_OUTPUT,pending?"pending=true\n":`digest=${digest}\n`);
  process.exit(0);
}
if (digest) {verifyRegistryBinding(digest);if(!prior) verifyUnrecordedImage(digest);}
else {
  run("docker", ["buildx", "create", "--driver", "docker-container", "--use"]);
  const native = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
  if (!meta.platforms.includes(native)) throw new Error("cannot smoke-test an image for a different platform");
  run("docker", ["buildx", "build", "--platform", native, "--load", "--tag", "native-package:smoke-test", context]);
  run("docker", ["run", "--rm", ...(local?["--network","none","--cap-drop","ALL","--security-opt","no-new-privileges"]:[]), "native-package:smoke-test", "--version"]);
  const annotations = bound ? ["--annotation", `index:io.gh-distribute.checksums-sha256=${checksumBinding}`,
    "--annotation", `index:io.gh-distribute.catalog-sha256=${catalogBinding}`] : [];
  run("docker", ["buildx", "build", "--platform", meta.platforms.join(","), "--push", ...annotations,
    "--label", `org.opencontainers.image.source=https://github.com/${meta.repo}`,
    "--label", `org.opencontainers.image.version=${meta.version}`,
    "--label", `org.opencontainers.image.licenses=${meta.license}`, "--tag", tagged, context]);
  if (bound) {
    digest = inspectDigest(tagged);
    if (!digest) throw new Error("pushed OCI version not found");
    verifyRegistryBinding(digest);
  }
}

if (track === "stable") {
  const latest = run("gh", ["api", `repos/${meta.repo}/releases/latest`, "--jq", ".tag_name"], { stdio: ["ignore", "pipe", "inherit"] });
  if (latest === `v${meta.version}` && (!bound || inspectDigest(`${meta.image}:latest`) !== digest)) {
    run("docker", ["buildx", "imagetools", "create", "--tag", `${meta.image}:latest`, bound ? `${meta.image}@${digest}` : tagged]);
  }
}

if (bound && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `digest=${digest}\n`);
