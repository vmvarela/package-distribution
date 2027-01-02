import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { priorReceipt } from "../scripts/native-ownership.mjs";
import { inspectRegistry } from "../scripts/native-registry.mjs";
const sha = "a".repeat(64);

test("native registry refuses conflicting existing versions and resumes partial wheels", async () => {
  const absent = async () => new Response(null, { status: 404 });
  const expected = { digest: "sha512-test" };
  assert.equal(await inspectRegistry("npm", "@owner/widget", "1.2.3", expected, absent), false);
  assert.equal(await inspectRegistry("npm", "@owner/widget", "1.2.3", expected,
    async () => Response.json({ version: "1.2.3", dist: { integrity: expected.digest } })), true);
  await assert.rejects(inspectRegistry("npm", "@owner/widget", "1.2.3", expected,
    async () => Response.json({ version: "1.2.3", dist: { integrity: "other" } })), /different bytes/);
  const files = { "widget-a.whl": sha, "widget-b.whl": sha };
  const entry = filename => ({ filename, digests: { sha256: sha } });
  assert.equal(await inspectRegistry("pypi", "widget", "1.2.3", { files },
    async () => Response.json({ urls: [entry("widget-a.whl")] })), false);
  assert.equal(await inspectRegistry("pypi", "widget", "1.2.3", { files },
    async () => Response.json({ urls: Object.keys(files).map(entry) })), true);
  await assert.rejects(inspectRegistry("pypi", "widget", "1.2.3", { files },
    async () => Response.json({ urls: [entry("unknown.whl")] })), /conflicting/);
  await assert.rejects(inspectRegistry("pypi", "widget", "1.2.3", { files },
    async () => new Response(null, { status: 403 })), /lookup failed/);
});

test("OCI bound preview reuses verified immutable manifest without publishing or latest", async t => {
  const dir = await mkdtemp(join(tmpdir(), "oci-reconcile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  await mkdir(bin);
  await writeFile(join(dir, "image.json"), JSON.stringify({
    image: "ghcr.io/owner/widget", repo: "owner/widget", license: "MIT", platforms: ["linux/amd64", "linux/arm64"], version: "1.2.3-rc.1",
  }));
  const digest = "sha256:" + sha;
  const receipt=join(dir,"receipt.json");
  await writeFile(receipt,JSON.stringify({channel:"oci",source:"owner/widget",registry:"owner/widget",version:"1.2.3-rc.1",checksums_sha256:sha,catalog_sha256:sha,digest}));
  await writeFile(join(bin, "docker"), `#!/bin/sh
echo "$*" >> "$CALLS"
if [ "$1" = login ]; then cat >/dev/null; exit 0; fi
case "$*" in
  *"--format"*) if [ "$MISSING" = yes ]; then echo "manifest unknown" >&2; exit 1; fi; printf '{"digest":"%s"}\\n' "$DIGEST" ;;
  *"--raw"*) printf '{"annotations":{"io.gh-distribute.checksums-sha256":"%s","io.gh-distribute.catalog-sha256":"%s"},"manifests":[{"platform":{"os":"linux","architecture":"amd64"}},{"platform":{"os":"linux","architecture":"arm64"}}]}\\n' "$ACTUAL_CHECKSUM" "$CATALOG" ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
  const calls = join(dir, "calls"), output = join(dir, "out");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: "dummy", GITHUB_ACTOR: "dummy", CALLS: calls, GITHUB_OUTPUT: output,
    DIGEST: digest, DISTRIBUTION_CHECKSUMS_SHA256: sha, DISTRIBUTION_CATALOG_SHA256: sha, ACTUAL_CHECKSUM: sha, CATALOG: sha };
  let r = spawnSync(process.execPath, ["scripts/native-oci-publish.mjs", dir, receipt], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(await readFile(output, "utf8"), new RegExp(digest));
  const log = await readFile(calls, "utf8");
  assert.doesNotMatch(log, /--push|:latest|imagetools create/);
  await writeFile(calls,"");
  r=spawnSync(process.execPath,["scripts/native-oci-publish.mjs",dir,receipt,"--check"],{env:{...env,GH_TOKEN:"",GITHUB_ACTOR:""},encoding:"utf8"});
  assert.equal(r.status,0,r.stderr);
  assert.doesNotMatch(await readFile(calls,"utf8"),/login|--push|:latest|imagetools create/);

  r = spawnSync(process.execPath, ["scripts/native-oci-publish.mjs", dir, receipt], { env: { ...env, ACTUAL_CHECKSUM: "b".repeat(64) }, encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /different or unverified/);
  assert.doesNotMatch(await readFile(calls, "utf8"), /--push|:latest|imagetools create/);
  r=spawnSync(process.execPath,["scripts/native-oci-publish.mjs",dir,receipt],{env:{...env,MISSING:"yes"},encoding:"utf8"});
  assert.notEqual(r.status,0);assert.match(r.stderr,/recorded OCI tag missing or changed/);
  assert.doesNotMatch(await readFile(calls,"utf8"),/--push|:latest|imagetools create/);
});


test("normalized registry name cannot be taken over through another project or version",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"native-owner-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(join(dir,"first"));
  const receipt={schema_version:1,project:"first",source:"upstream/first",channel:"pypi",registry:"widget_name",version:"1.2.3",track:"stable",checksums_sha256:sha,catalog_sha256:sha};
  await writeFile(join(dir,"first","1.2.3.json"),JSON.stringify(receipt));
  const plan={catalog:{project:"first",repo:"upstream/first",channels:{pypi:{package:"widget-name"}}},channel:"pypi",version:"1.2.3",track:"stable",checksumSHA256:sha,catalogSHA256:sha};
  assert.deepEqual(await priorReceipt(plan,dir),receipt);
  await assert.rejects(priorReceipt({...plan,version:"2.0.0",catalog:{...plan.catalog,repo:"upstream/second",project:"second"}},dir),/another source/);
  await assert.rejects(priorReceipt({...plan,checksumSHA256:"b".repeat(64)},dir),/binding differs/);
});

test("unrecorded OCI recovery compares remote bytes and configuration without executing or pushing",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"oci-adopt-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const bin=join(dir,"bin"), fs=join(dir,"fs");
  await mkdir(bin);await mkdir(fs);
  await writeFile(join(dir,"image.json"),JSON.stringify({image:"ghcr.io/owner/widget",repo:"owner/widget",license:"MIT",platforms:["linux/amd64"],version:"1.2.3-rc.1"}));
  await writeFile(join(fs,"program"),"verified");
  assert.equal(spawnSync("tar",["-cf",join(dir,"good.tar"),"-C",fs,"."]).status,0);
  await writeFile(join(fs,"program"),"tampered");
  assert.equal(spawnSync("tar",["-cf",join(dir,"bad.tar"),"-C",fs,"."]).status,0);
  const digest="sha256:"+sha;
  await writeFile(join(bin,"docker"),`#!/bin/sh
echo "$*" >> "$CALLS"
if [ "$1" = login ]; then cat >/dev/null; exit 0; fi
case "$*" in
  *"--format"*) printf '{"digest":"%s"}\\n' "$DIGEST" ;;
  *"--raw"*) printf '{"annotations":{"io.gh-distribute.checksums-sha256":"%s","io.gh-distribute.catalog-sha256":"%s"},"manifests":[{"platform":{"os":"linux","architecture":"amd64"}}]}\\n' "$SHA" "$SHA" ;;
  "create "*) case "$4" in ghcr.io/*) echo remote ;; *) echo local ;; esac ;;
  "export "*) if [ "$4" = remote ] && [ "$MISMATCH" = yes ]; then cp "$BAD" "$3"; else cp "$GOOD" "$3"; fi ;;
  "image inspect "*) printf '{"bad":0}' >/dev/null; printf '[{"Os":"linux","Architecture":"amd64","Config":{"User":"65532:65532","Entrypoint":["/usr/local/bin/entrypoint"]}}]\\n' ;;
  "buildx create"*|"buildx build"*|"pull "*|"rm "*) exit 0 ;;
  *) exit 99 ;;
esac
`,{mode:0o755});
  const calls=join(dir,"calls"), env={...process.env,PATH:`${bin}:${process.env.PATH}`,GH_TOKEN:"dummy",GITHUB_ACTOR:"dummy",CALLS:calls,DIGEST:digest,SHA:sha,DISTRIBUTION_CHECKSUMS_SHA256:sha,DISTRIBUTION_CATALOG_SHA256:sha,GOOD:join(dir,"good.tar"),BAD:join(dir,"bad.tar")};
  let r=spawnSync(process.execPath,["scripts/native-oci-publish.mjs",dir],{env,encoding:"utf8"});
  assert.equal(r.status,0,r.stderr);
  r=spawnSync(process.execPath,["scripts/native-oci-publish.mjs",dir],{env:{...env,MISMATCH:"yes"},encoding:"utf8"});
  assert.notEqual(r.status,0);assert.match(r.stderr,/python3 failed/);
  assert.doesNotMatch(await readFile(calls,"utf8"),/--push|^run |:latest/m);
});
