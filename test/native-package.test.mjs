import { test } from "node:test";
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
