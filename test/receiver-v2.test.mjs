import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveEnvelope, verifySourceManifest, downloadVerifiedRelease } from "../scripts/receiver-v2.mjs";
import { validateCatalog } from "../scripts/validate-catalog.mjs";
import { publish as scoop } from "../scripts/scoop-publish.mjs";
import { assertPending,writePagesMarker,verifyPages,verifyLegacyIndex,enrollSource } from "../scripts/receiver-state.mjs";
import { publish as nix } from "../scripts/nix-publish.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
const actor = "maintainer";
const receiver = "owner/receiver";
const options = channel => ({ channel, track: "stable", receiver, actor });
function event(channel, project = "new-package") {
  const item = {
    repo: receiver, package: project,
    assets: channel === "scoop" ? { "64bit": `${project}-windows-amd64.exe` } : { "x86_64-linux": `${project}-linux-amd64` },
    architectures: channel === "scoop" ? ["64bit"] : ["x86_64-linux"],
    ...(channel === "scoop" ? { description: "Test", license: "MIT" } : {}),
  };
  const catalog = JSON.stringify({ schema_version: 1, project, repo: "upstream/project", checksums: "sha256sums.txt", channels: { [channel]: item } });
  return { action: "distribute-package", sender: { login: actor }, client_payload: { package: project, version: "1.2.3", track: "stable", channel, catalog, catalog_sha256: hash(catalog), checksums_sha256: hash("fixture") } };
}
function edit(e, mutate) {
  const copy = structuredClone(e), catalog = JSON.parse(copy.client_payload.catalog);
  mutate(catalog);
  copy.client_payload.catalog = JSON.stringify(catalog);
  copy.client_payload.catalog_sha256 = hash(copy.client_payload.catalog);
  return copy;
}

test("single-channel catalog requires no fake APT route", () => {
  const e = event("scoop");
  const c = resolveEnvelope(e, options("scoop")).catalog;
  assert.deepEqual(validateCatalog(c), []);
  c.channels = {};
  assert.match(validateCatalog(c).join(", "), /at least one channel/);
});
test("reject unauthorized actor, mismatched route, preview, extra fields, oversized and altered envelopes", () => {
  const e = event("scoop");
  assert.throws(() => resolveEnvelope(e, { ...options("scoop"), actor: "other" }), /unauthorized/);
  assert.equal(resolveEnvelope({ ...e, sender: { login: "distributor[bot]" } }, { ...options("scoop"), actor: "maintainer,distributor[bot]" }).version, "1.2.3");
  assert.throws(() => resolveEnvelope(e, options("nix")), /route/);
  assert.throws(() => resolveEnvelope(edit(e, c => c.channels.scoop.repo = "other/repo"), options("scoop")), /authenticated receiver/);
  assert.throws(() => resolveEnvelope(edit(e, c => c.channels.scoop.package = ".."), options("scoop")), /authenticated receiver/);
  const preview = structuredClone(e);
  preview.client_payload.version = "1.2.3-rc.1";
  assert.throws(() => resolveEnvelope(preview, options("scoop")), /stable version/);
  const extra = structuredClone(e);
  extra.client_payload.token = "must-not-be-accepted";
  assert.throws(() => resolveEnvelope(extra, options("scoop")), /envelope fields/);
  const altered = structuredClone(e);
  altered.client_payload.catalog += " ";
  assert.throws(() => resolveEnvelope(altered, options("scoop")), /SHA-256/);
  assert.throws(() => resolveEnvelope(edit(e, c => c.channels.scoop.description = "x".repeat(17000)), options("scoop")), /size/);
});
for (const [channel, publish, path] of [["scoop", scoop, p => `bucket/${p}.json`], ["nix", nix, p => `pkgs/${p}/versions.json`]]) {
  test(`${channel}: two unknown packages through the same envelope/receiver, retain state and no-op on retry`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "receiver-v2-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    async function stage(project, body, out, stateDir) {
      const e = event(channel, project);
      const asset = Object.values(JSON.parse(e.client_payload.catalog).channels[channel].assets)[0];
      const sourceDir = join(dir, out + "-source");
      await mkdir(sourceDir);
      await writeFile(join(sourceDir, asset), body);
      const sums = `${hash(body)}  ${asset}\n`;
      await writeFile(join(sourceDir, "sha256sums.txt"), sums);
      e.client_payload.checksums_sha256 = hash(sums);
      const resolved = resolveEnvelope(e, options(channel));
      await verifySourceManifest(resolved, sourceDir);
      return publish({ ...resolved, sourceDir, out: join(dir, out), stateDir: join(dir, stateDir) });
    }
    assert.equal((await stage("first", "first bytes", "first", "empty")).action, "promote");
    assert.equal((await stage("second", "second bytes", "second", "first.state")).action, "promote");
    assert.equal((await stage("second", "second bytes", "repeat", "second.state")).action, "noop");
    const takeover=edit(event(channel,"second"),c=>{c.repo="other/producer";});
    const stolen=resolveEnvelope(takeover,options(channel));
    await assert.rejects(publish({...stolen,version:"2.0.0",sourceDir:join(dir,"second-source"),out:join(dir,"stolen"),stateDir:join(dir,"second.state")}),/another source repository/);
    const previous = JSON.parse(await readFile(join(dir, "second.state/first/state.json"), "utf8"));
    assert.equal(previous.version, "1.2.3");
    assert.ok((await readFile(join(dir, "second", path("second")), "utf8")).includes("1.2.3"));
    await assert.rejects(stage("second", "changed bytes", "conflict", "second.state"), /same version has different content/);
  });
}


test("APT: envelope stages a signed index for a new package without a catalog PR", async t => {
  const { execFileSync, spawnSync } = await import("node:child_process");
  if (["dpkg-deb", "gpg"].some(cmd => spawnSync(cmd, ["--version"]).status !== 0)) {
    if (process.env.APT_PUBLISH_TEST_REQUIRE_TOOLS === "1") assert.fail("dpkg-deb/gpg unavailable");
    return t.skip("dpkg-deb/gpg unavailable");
  }
  const { publish } = await import("../scripts/apt-publish.mjs");
  const dir = await mkdtemp(join(tmpdir(), "receiver-apt-"));
  const oldHome = process.env.GNUPGHOME;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.GNUPGHOME;
    else process.env.GNUPGHOME = oldHome;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.GNUPGHOME = join(dir, "gnupg");
  await mkdir(process.env.GNUPGHOME, { mode: 0o700 });
  execFileSync("gpg", ["--batch", "--pinentry-mode", "loopback", "--passphrase", "", "--quick-gen-key", "receiver@invalid", "default", "default", "never"], { stdio: "ignore" });
  const e = edit(event("apt"), c => {
    c.channels.apt.assets = { amd64: "new-package_{version}_amd64.deb" };
    c.channels.apt.architectures = ["amd64"];
  });
  const stage = join(dir, "deb"), sourceDir = join(dir, "source");
  await mkdir(join(stage, "DEBIAN"), { recursive: true });
  await mkdir(sourceDir);
  await writeFile(join(stage, "DEBIAN/control"), "Package: new-package\nVersion: 1.2.3\nArchitecture: amd64\nMaintainer: Test <test@invalid>\nDescription: fixture\n");
  const asset = "new-package_1.2.3_amd64.deb";
  execFileSync("dpkg-deb", ["--root-owner-group", "--build", stage, join(sourceDir, asset)], { stdio: "ignore" });
  const sums = `${hash(await readFile(join(sourceDir, asset)))}  ${asset}\n`;
  await writeFile(join(sourceDir, "sha256sums.txt"), sums);
  e.client_payload.checksums_sha256 = hash(sums);
  const resolved = resolveEnvelope(e, options("apt"));
  await verifySourceManifest(resolved, sourceDir);
  const out = join(dir, "candidate");
  const result = await publish({ ...resolved, sourceDir, out, stateDir: join(dir, "empty"), releaseDate: "2027-01-02", gpgKeyId: "receiver@invalid" });
  assert.equal(result.action, "promote");
  assert.match(await readFile(join(out, "dists/stable/InRelease"), "utf8"), /BEGIN PGP SIGNED MESSAGE/);
  execFileSync("gpg", ["--verify", join(out, "dists/stable/InRelease")], { stdio: "ignore" });
  const repeated = await publish({ ...resolved, sourceDir, out: join(dir, "repeat"), stateDir: out + ".state", releaseDate: "2027-01-02", gpgKeyId: "receiver@invalid" });
  assert.equal(repeated.action, "noop");
  execFileSync(process.execPath, ["scripts/receiver-index.mjs", "apt", receiver, out]);
  assert.match(await readFile(join(out, "index.html"), "utf8"), /new-package/);
  await writeFile(join(out,"key.gpg"),await readFile(join(out,"key.asc")));
  await writePagesMarker("apt",out);
  const fetchSite=async url=>{
    try{return new Response(await readFile(join(out,url.slice("https://fixture/".length))));}
    catch(e){if(e.code==="ENOENT")return new Response(null,{status:404});throw e;}
  };
  await verifyLegacyIndex("apt",out+".state","https://fixture",fetchSite);
  await assert.rejects(verifyLegacyIndex("apt",out+".state","https://fixture",async url=>url.endsWith("binary-amd64/Packages")?new Response("Package: extra\nVersion: 1.0.0\nSHA256: bad\n"):fetchSite(url)),/legacy live index differs/);
  const a={package:"new-package",version:"1.2.3"}, b={package:"another",version:"1.2.3"};
  await writeFile(join(out+".state",".pending.json"),JSON.stringify(a));
  assert.equal(await assertPending(out+".state",a),true);
  await assert.rejects(assertPending(out+".state",b),/another Pages deployment/);
  await assert.rejects(verifyPages(out+".state","https://fixture",async()=>new Response("old deployed index")),/live Pages index differs/);
  assert.equal(await assertPending(out+".state",a),true);
  await verifyPages(out+".state","https://fixture",fetchSite);
  await assert.rejects(assertPending(out+".state",b),/another Pages deployment/);
  await assert.rejects(verifyPages(out+".state","https://fixture",async()=>new Response("changed")),/live Pages index differs/);
  const retry=await publish({...resolved,sourceDir,out:join(dir,"retry"),stateDir:out+".state",releaseDate:"2027-01-02",gpgKeyId:"receiver@invalid",force:true});
  assert.equal(retry.action,"noop");
  assert.ok(await readFile(join(dir,"retry.state/new-package/state.json")));
  await rm(join(out+".state",".pending.json"));
  assert.equal(await assertPending(out+".state",b),false);
});


test("download once and reject mutated checksum manifest after planning", async t => {
  const e = event("scoop");
  const asset = "new-package-windows-amd64.exe";
  const bytes = "original bytes";
  const sums = `${hash(bytes)}  ${asset}\n`;
  e.client_payload.checksums_sha256 = hash(sums);
  const resolved = resolveEnvelope(e, options("scoop"));
  const original = globalThis.fetch;
  let changed = false;
  const seen = [];
  globalThis.fetch = async url => {
    seen.push(url);
    if (url.includes("/releases/tags/")) return Response.json({
      tag_name: "v1.2.3", draft: false, prerelease: false,
      assets: [{ name: "sha256sums.txt", browser_download_url: "https://fixture/sums" }, { name: asset, browser_download_url: "https://fixture/binary" }],
    });
    if (url.endsWith("/sums")) return new Response(changed ? "modified checksum manifest" : sums);
    return new Response(bytes);
  };
  t.after(() => { globalThis.fetch = original; });
  const dir = await downloadVerifiedRelease(resolved, "scoop");
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(await readFile(join(dir, asset), "utf8"), bytes);
  assert.deepEqual(seen, ["https://api.github.com/repos/upstream/project/releases/tags/v1.2.3", "https://fixture/sums", "https://fixture/binary"]);
  changed = true;
  await assert.rejects(downloadVerifiedRelease(resolved, "scoop"), /checksum manifest changed/);
});


test("whole-receiver enrollment checks RPM/APK inventory on every architecture",async t=>{
  const {spawnSync}=await import("node:child_process");
  const {gzipSync}=await import("node:zlib");
  const dir=await mkdtemp(join(tmpdir(),"legacy-index-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const state=join(dir,"state");
  await mkdir(join(state,"widget"),{recursive:true});
  await writeFile(join(state,"widget/state.json"),JSON.stringify({architectures:{x86_64:[{version:"1.2.3",sha256:hash("data")}]}}));
  const rpmFetch=async url=>{
    if(url.includes("aarch64/"))return new Response(null,{status:404});
    if(url.endsWith("repomd.xml"))return new Response('<data type="primary"><location href="repodata/primary.xml.gz"/></data>');
    return new Response(gzipSync('<package type="rpm"><name>widget</name><version epoch="0" ver="1.2.3" rel="1"/></package>'));
  };
  await verifyLegacyIndex("rpm",state,"https://fixture",rpmFetch);
  await assert.rejects(verifyLegacyIndex("rpm",state,"https://fixture",async url=>url.endsWith("primary.xml.gz")?new Response(gzipSync('<package type="rpm"><name>unexpected</name><version ver="1.2.3"/></package>')):rpmFetch(url)),/legacy live index differs/);
  await writeFile(join(dir,"APKINDEX"),"P:widget\nV:1.2.3\n");
  assert.equal(spawnSync("tar",["-czf",join(dir,"APKINDEX.tar.gz"),"-C",dir,"APKINDEX"]).status,0);
  const apkFetch=async url=>url.includes("aarch64/")?new Response(null,{status:404}):new Response(await readFile(join(dir,"APKINDEX.tar.gz")));
  await verifyLegacyIndex("apk",state,"https://fixture",apkFetch);
});

test("legacy source enrollment uses reviewed old catalog and never adopts another source",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"legacy-source-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(join(dir,"state/widget"),{recursive:true});await mkdir(join(dir,"old-catalog"));
  await writeFile(join(dir,"state/widget/state.json"),JSON.stringify({package:"widget"}));
  const old={repo:"upstream/first",channels:{nix:{repo:"owner/receiver",package:"widget"}}};
  await writeFile(join(dir,"old-catalog/old.json"),JSON.stringify(old));
  await assert.rejects(enrollSource(join(dir,"state"),{...old,repo:"upstream/second"},"nix",join(dir,"old-catalog")),/not uniquely enrolled/);
  assert.equal(await enrollSource(join(dir,"state"),old,"nix",join(dir,"old-catalog")),true);
  assert.equal(await enrollSource(join(dir,"state"),old,"nix",join(dir,"old-catalog")),false);
  assert.equal(JSON.parse(await readFile(join(dir,"state/widget/state.json"),"utf8")).source_repo,"upstream/first");
});
