import { test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stage } from "../scripts/native-package.mjs";
import { sha256 } from "../scripts/apt-publish.mjs";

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
  await stage(f);
  const manifest = JSON.parse(await readFile(join(f.out, "package.json")));
  assert.equal(manifest.name, "@vmvarela/sql-pipe");
  assert.equal(manifest.version, version);
  assert.deepEqual(manifest.bin, { "sql-pipe": "bin/launcher.js" });
  assert.equal(manifest.repository.url, "git+https://github.com/vmvarela/sql-pipe.git");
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
