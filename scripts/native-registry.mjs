// Compare public registry bytes before publishing, and write a verified receipt afterwards.
import { createHash } from "node:crypto";
import { readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspectAur } from "./aur-package.mjs";
import { pathToFileURL } from "node:url";

const hash = (bytes, algorithm = "sha256", encoding = "hex") => createHash(algorithm).update(bytes).digest(encoding);

export async function inspectRegistry(channel, name, version, expected, fetcher = fetch) {
  const url = channel === "npm" ? `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}` :
    `https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`;
  const response = await fetcher(url);
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`registry lookup failed: HTTP ${response.status}`);
  const data = await response.json();
  if (channel === "npm") {
    if (data.version !== version || data.dist?.integrity !== expected.digest) throw new Error("npm version already contains different bytes");
    return true;
  }
  const seen = new Set();
  for (const file of data.urls ?? []) {
    if (seen.has(file.filename) || file.yanked || !Object.hasOwn(expected.files,file.filename) || expected.files[file.filename] !== file.digests?.sha256) {
      throw new Error(`PyPI version contains conflicting or yanked file: ${file.filename}`);
    }
    seen.add(file.filename);
  }
  return seen.size === Object.keys(expected.files).length;
}

export async function expectedArtifacts(channel, dir) {
  if (channel === "npm") {
    const names = (await readdir(dir)).filter(n => n.endsWith(".tgz"));
    if (names.length !== 1) throw new Error("expected exactly one npm tarball");
    return { digest: "sha512-" + hash(await readFile(join(dir, names[0])), "sha512", "base64") };
  }
  const files = {};
  for (const name of (await readdir(join(dir, "candidate"))).filter(n => n.endsWith(".whl"))) {
    files[name] = hash(await readFile(join(dir, "candidate", name)));
  }
  if (!Object.keys(files).length) throw new Error("no Python wheel");
  return { files };
}

async function main() {
  const [mode, dir, ociDigest] = process.argv.slice(2);
  const plan = JSON.parse(await readFile(join(dir, "plan.json"), "utf8"));
  const { catalog, channel, version, track, checksumSHA256, catalogSHA256 } = plan;
  const prior=await readFile(join(dir,"prior-receipt.json"),"utf8").then(JSON.parse).catch(e=>{if(e.code==="ENOENT")return null;throw e;});
  if (!["npm","pypi","oci","aur"].includes(channel)) throw new Error("unsupported native registry");
  const registry = channel === "oci" ? catalog.channels.oci.repo.toLowerCase() : catalog.channels[channel].package;
  let expected;
  if (channel === "oci") {
    if (mode !== "verify" || !/^sha256:[0-9a-f]{64}$/.test(ociDigest ?? "")) throw new Error("verified OCI manifest digest required");
    expected = { digest: ociDigest };
    if(prior&&prior.digest!==ociDigest) throw new Error("recorded OCI digest changed");
  } else if(channel==="aur") {
    if(mode!=="verify") throw new Error("AUR requires dedicated precheck");
    const bytes=await readFile(join(dir,"candidate","PKGBUILD"));
    expected={digest:"sha256:"+hash(bytes)};
    let complete=false;
    for(let i=0;i<4;i++){
      try {complete=(await inspectAur(plan,bytes)).complete;} catch(e){if(i===3)throw e;}
      if(complete) break;
      if(i<3) await new Promise(resolve=>setTimeout(resolve,5000));
    }
    if(!complete) throw new Error("AUR publication not verified");
  } else {
    expected = await expectedArtifacts(channel, dir);
    let complete = await inspectRegistry(channel, registry, version, expected);
    if(prior&&(!complete||(channel==="npm"?prior.digest!==expected.digest:JSON.stringify(prior.files)!==JSON.stringify(expected.files))))throw new Error("recorded registry publication missing or changed; no publication");
    if (mode === "check") {
      await writeFile(process.env.GITHUB_OUTPUT, `pending=${!complete}\n`, { flag: "a" });
      return;
    }
    if (mode !== "verify") throw new Error("invalid registry operation");
    for (let attempt = 0; !complete && attempt < 3; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 5000));
      complete = await inspectRegistry(channel, registry, version, expected);
    }
    if (!complete) throw new Error("registry publication not verified");
  }
  await mkdir(join(dir, "receipt"), { recursive: true });
  await writeFile(join(dir, "receipt", "state.json"), JSON.stringify({
    schema_version: 1, project: catalog.project, source: catalog.repo, channel, registry,
    version, track, checksums_sha256: checksumSHA256, catalog_sha256: catalogSHA256, ...expected,
  }, null, 2) + "\n");
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err.message); process.exitCode = 1; });
}

