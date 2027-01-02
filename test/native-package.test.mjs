import { test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stage } from "../scripts/native-package.mjs";
import { sha256, releaseTrack, downloadRelease } from "../scripts/apt-publish.mjs";

const catalog = JSON.parse(await readFile(new URL("../catalog/sql-pipe.json", import.meta.url), "utf8"));
const version = "0.28.2";
async function fixture(t, channelName) {
  const dir = await mkdtemp(join(tmpdir(), "native-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sourceDir = join(dir, "source");
  await mkdir(sourceDir);
  const channel = catalog.channels[channelName];
  let sums = "";
  for (const name of new Set(Object.values(channel.assets))) {
    const bytes = Buffer.from(`example ${name}\n`);
    await writeFile(join(sourceDir, name), bytes);
    sums += `${sha256(bytes)}  ${name}\n`;
  }
  await writeFile(join(sourceDir, catalog.checksums), sums);
  const licensePath = join(dir, "LICENSE");
  await writeFile(licensePath, "MIT test license");
  return { catalog, channelName, version, sourceDir, out: join(dir, "out"), licensePath };
}

test("npm metadata, architecture mappings and CLI name preserved", async t => {
  const f = await fixture(t, "npm");
  f.catalog.channels.npm.repo="vmvarela/distributor";
  await stage(f);
  const manifest = JSON.parse(await readFile(join(f.out, "package.json")));
  assert.equal(manifest.name, "@vmvarela/sql-pipe");
  assert.equal(manifest.version, version);
  assert.deepEqual(manifest.bin, { "sql-pipe": "bin/launcher.js" });
  assert.equal(manifest.repository.url, "git+https://github.com/vmvarela/distributor.git");
  assert.equal(manifest.homepage,"https://github.com/vmvarela/sql-pipe");
  assert.equal(await readFile(join(f.out, "bin", "native", "win32-arm64.exe"), "utf8"), "example sql-pipe-aarch64-windows.exe\n");
  assert.equal((await readdir(join(f.out, "bin", "native"))).length, 10);
});

test("OCI context has correct bytes, CLI links and platform metadata", async t => {
  const f = await fixture(t, "oci");
  await stage(f);
  assert.equal(await readFile(join(f.out, "binaries", "arm64", "sql-pipe"), "utf8"), "example sql-pipe-aarch64-linux\n");
  assert.equal(await readlink(join(f.out, "binaries", "amd64", "entrypoint")), "sql-pipe");
  const meta = JSON.parse(await readFile(join(f.out, "image.json"), "utf8"));
  assert.equal(meta.image, "ghcr.io/vmvarela/sql-pipe");
  assert.deepEqual(meta.platforms, ["linux/amd64", "linux/arm64"]);
});

test("PyPI produces all seven platform wheels under the registered name", async t => {
  const f = await fixture(t, "pypi");
  await stage(f);
  const files = await readdir(f.out);
  assert.equal(files.length, 7);
  assert.ok(files.every(name => name.startsWith("vmvarela_sql_pipe-0.28.2-py3-none-") && name.endsWith(".whl")));
});

for (const channel of ["npm", "pypi", "oci"]) {
  test(`${channel} refuses tampered native asset before writing output`, async t => {
    const f = await fixture(t, channel);
    await writeFile(join(f.sourceDir, Object.values(catalog.channels[channel].assets)[0]), "tampered");
    await assert.rejects(stage(f), /sha256 mismatch/);
    assert.ok(!existsSync(f.out));
  });
}

const smb = JSON.parse(await readFile(new URL("../catalog/smbwebclient.json", import.meta.url), "utf8"));

async function companionFixture(t, channelName) {
  const f = await fixture(t, channelName);
  f.catalog = smb;
  const cfg = smb.native_files;
  const binaries = Object.values(smb.channels[channelName].assets);
  const names = new Set([...binaries, ...cfg.licenses, ...cfg.common, ...binaries.flatMap(n => cfg.by_asset[n])]);
  let sums = "";
  for (const name of names) {
    const bytes = Buffer.from(`example ${name}\n`);
    await writeFile(join(f.sourceDir, name), bytes);
    sums += `${sha256(bytes)}  ${name}\n`;
  }
  await writeFile(join(f.sourceDir, smb.checksums), sums);
  return f;
}

test("npm includes verified license notices and relink files for all packaged binaries", async t => {
  const f = await companionFixture(t, "npm");
  await stage(f);
  const files = await readdir(join(f.out, "support"));
  assert.deepEqual(new Set(files), new Set([
    ...smb.native_files.licenses, ...smb.native_files.common,
    ...Object.values(smb.native_files.by_asset).flat(),
  ]));
  const { stdout, status, stderr } = spawnSync("npm", ["pack", "--dry-run", "--json"], { cwd: f.out, encoding: "utf8", env: { ...process.env, npm_config_cache: join(f.sourceDir, "npm-cache") } });
  assert.equal(status, 0, stdout + stderr);
  const packed = JSON.parse(stdout)[0].files.map(file => file.path);
  for (const name of files) assert.ok(packed.includes(`support/${name}`));
});

test("OCI context contains only the matching target's relink objects", async t => {
  const f = await companionFixture(t, "oci");
  await stage(f);
  for (const [platform, binary] of Object.entries(smb.channels.oci.assets)) {
    const root = join(f.out, "support", platform);
    assert.equal(await readFile(join(root, "LICENSE"), "utf8"), "MIT test license");
    const dir = join(root, "usr", "share", "native-package");
    const files = await readdir(dir);
    assert.deepEqual(new Set(files), new Set([...smb.native_files.licenses,
      ...smb.native_files.common, ...smb.native_files.by_asset[binary]]));
    assert.equal(await readFile(join(dir, smb.native_files.by_asset[binary][0]), "utf8"),
      `example ${smb.native_files.by_asset[binary][0]}\n`);
  }
});

test("each wheel contains licenses, license metadata and its target-specific relinking material", async t => {
  const f = await companionFixture(t, "pypi");
  await stage(f);
  for (const [platform, binary] of Object.entries(smb.channels.pypi.assets)) {
    const file = (await readdir(f.out)).find(name => name.endsWith(`-${platform}.whl`));
    assert.ok(file);
    const { stdout, status } = spawnSync(process.env.PYTHON || "python", ["-c", `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    print(json.dumps({"files": z.namelist(), "metadata": z.read(next(n for n in z.namelist() if n.endswith("/METADATA"))).decode()}))
`, join(f.out, file)], { encoding: "utf8" });
    assert.equal(status, 0);
    const result = JSON.parse(stdout);
    const licenses = result.files.filter(n => n.includes(".dist-info/licenses/")).map(n => n.split("/").pop());
    assert.deepEqual(new Set(licenses), new Set(["LICENSE", ...smb.native_files.licenses]));
    for (const name of smb.native_files.licenses) assert.ok(result.metadata.includes(`License-File: ${name}`));
    assert.ok(result.metadata.includes("License-Expression: MIT AND LGPL-2.1-or-later"));
    const support = result.files.filter(n => n.includes(".data/data/share/smbwebclient/")).map(n => n.split("/").pop());
    assert.deepEqual(new Set(support), new Set([...smb.native_files.common, ...smb.native_files.by_asset[binary]]));
  }
});

for (const channel of ["npm", "pypi", "oci"]) {
  test(`${channel} rejects missing or altered compliance files before staging`, async t => {
    const f = await companionFixture(t, channel);
    const name = smb.native_files.licenses[0];
    await writeFile(join(f.sourceDir, name), "tampered");
    await assert.rejects(stage(f), /sha256 mismatch/);
    assert.ok(!existsSync(f.out));
    await rm(join(f.sourceDir, name));
    await assert.rejects(stage(f), /missing asset/);
    assert.ok(!existsSync(f.out));
  });
}


test("testing versions are explicit and cannot be mistaken for stable versions", () => {
  assert.equal(releaseTrack("4.0.0"), "stable");
  for (const suffix of ["alpha.1", "beta.2", "rc.3"]) assert.equal(releaseTrack(`4.0.0-${suffix}`), "testing");
  for (const invalid of ["4.0.0-rc", "4.0.0-rc.01", "04.0.0-rc.1", "4.0.0-rc.9007199254740992", "4.0.0+build", "4.0.0/rc.1"]) {
    assert.throws(() => releaseTrack(invalid));
  }
});

test("testing OCI preserves the verified companion layout; other channels refuse", async t => {
  const f = await companionFixture(t, "oci");
  f.version = "4.0.0-rc.3";
  await stage(f);
  assert.equal(JSON.parse(await readFile(join(f.out, "image.json"))).version, f.version);
  for (const arch of ["amd64", "arm64"]) {
    assert.ok(existsSync(join(f.out, "support", arch, "usr/share/native-package/RELINK.md")));
  }
  for (const channelName of ["npm", "pypi"]) {
    await assert.rejects(stage({ ...f, channelName }), /testing not configured/);
  }
  await assert.rejects(stage({ ...f, catalog }), /testing not configured/);
});

test("testing release metadata must match the requested tag and flag", async t => {
  const version = "4.0.0-rc.3";
  const valid = { draft: false, prerelease: true, tag_name: `v${version}`, assets: [] };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let release = valid;
  globalThis.fetch = async () => new Response(JSON.stringify(release));
  const args = { repo: "o/r", version, names: [], track: "testing" };
  const dir = await downloadRelease(args);
  await rm(dir, { recursive: true, force: true });
  for (release of [{ ...valid, draft: true }, { ...valid, prerelease: false }, { ...valid, tag_name: "v4.0.0-rc.2" }]) {
    await assert.rejects(downloadRelease(args), /draft or prerelease|not a published matching prerelease/);
  }
  await assert.rejects(downloadRelease({ ...args, track: "stable" }), /does not match track/);
  await assert.rejects(downloadRelease({ ...args, version: "4.0.0" }), /does not match track/);
});

test("OCI CLI sets prepared output only for enabled testing releases", async t => {
  const f = await companionFixture(t, "oci");
  const output = join(f.sourceDir, "output");
  const run = (project, source) => spawnSync(process.execPath, ["scripts/native-package.mjs", "--catalog", `catalog/${project}.json`,
    "--channel", "oci", "--version", "4.0.0-rc.3", "--source", source,
    "--out", f.out, "--license", f.licensePath], { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output } });
  for (const project of ["sql-pipe", "ghoten"]) {
    const skipped = run(project, "/does-not-exist");
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stdout, /Testing not configured/);
    assert.ok(!existsSync(f.out) && !existsSync(output));
  }
  const prepared = run("smbwebclient", f.sourceDir);
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(await readFile(output, "utf8"), "prepared=true\n");
  assert.equal(JSON.parse(await readFile(join(f.out, "image.json"))).version, "4.0.0-rc.3");
});

test("OCI publisher never promotes a testing image to latest", async t => {
  const dir = await mkdtemp(join(tmpdir(), "oci-publish-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  await mkdir(bin);
  for (const cmd of ["docker", "gh"]) {
    await writeFile(join(bin, cmd), `#!/bin/sh
echo "${cmd} $*" >> "$CALLS"
if [ "$1" = login ]; then cat >/dev/null; fi
if [ "${cmd}" = gh ]; then echo "$LATEST"; fi
`, { mode: 0o755 });
  }
  for (const [version, latest, promote] of [
    ["4.0.0-rc.3", "v4.0.0-rc.3", false], ["4.0.0", "v4.0.0", true], ["3.0.0", "v4.0.0", false],
  ]) {
    const calls = join(dir, "calls");
    await writeFile(calls, "");
    await writeFile(join(dir, "image.json"), JSON.stringify({
      image: "ghcr.io/vmvarela/smbwebclient", repo: "vmvarela/smbwebclient", license: "MIT",
      platforms: ["linux/amd64", "linux/arm64"], version,
    }));
    const r = spawnSync(process.execPath, ["scripts/native-oci-publish.mjs", dir], { encoding: "utf8", env: {
      ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: "dummy", GITHUB_ACTOR: "dummy", CALLS: calls, LATEST: latest,
    }});
    assert.equal(r.status, 0, r.stderr);
    const log = await readFile(calls, "utf8");
    assert.ok(log.includes(`--tag ghcr.io/vmvarela/smbwebclient:${version}`));
    assert.equal(log.includes("gh api "), !version.includes("-rc."));
    assert.equal(log.includes("imagetools create --tag ghcr.io/vmvarela/smbwebclient:latest"), promote);
  }
});
