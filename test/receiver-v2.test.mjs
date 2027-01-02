import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveEnvelope } from "../scripts/receiver-v2.mjs";
import { validateCatalog } from "../scripts/validate-catalog.mjs";
import { publish as scoop } from "../scripts/scoop-publish.mjs";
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
  return { action: "distribute-package", sender: { login: actor }, client_payload: { package: project, version: "1.2.3", track: "stable", channel, catalog, catalog_sha256: hash(catalog) } };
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
      const resolved = resolveEnvelope(event(channel, project), options(channel));
      const asset = Object.values(resolved.catalog.channels[channel].assets)[0];
      const sourceDir = join(dir, out + "-source");
      await mkdir(sourceDir);
      await writeFile(join(sourceDir, asset), body);
      await writeFile(join(sourceDir, "sha256sums.txt"), `${hash(body)}  ${asset}\n`);
      return publish({ ...resolved, sourceDir, out: join(dir, out), stateDir: join(dir, stateDir) });
    }
    assert.equal((await stage("first", "first bytes", "first", "empty")).action, "promote");
    assert.equal((await stage("second", "second bytes", "second", "first.state")).action, "promote");
    assert.equal((await stage("second", "second bytes", "repeat", "second.state")).action, "noop");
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
  const resolved = resolveEnvelope(e, options("apt"));
  const stage = join(dir, "deb"), sourceDir = join(dir, "source");
  await mkdir(join(stage, "DEBIAN"), { recursive: true });
  await mkdir(sourceDir);
  await writeFile(join(stage, "DEBIAN/control"), "Package: new-package\nVersion: 1.2.3\nArchitecture: amd64\nMaintainer: Test <test@invalid>\nDescription: fixture\n");
  const asset = "new-package_1.2.3_amd64.deb";
  execFileSync("dpkg-deb", ["--root-owner-group", "--build", stage, join(sourceDir, asset)], { stdio: "ignore" });
  await writeFile(join(sourceDir, "sha256sums.txt"), `${hash(await readFile(join(sourceDir, asset)))}  ${asset}\n`);
  const out = join(dir, "candidate");
  const result = await publish({ ...resolved, sourceDir, out, stateDir: join(dir, "empty"), releaseDate: "2027-01-02", gpgKeyId: "receiver@invalid" });
  assert.equal(result.action, "promote");
  assert.match(await readFile(join(out, "dists/stable/InRelease"), "utf8"), /BEGIN PGP SIGNED MESSAGE/);
  execFileSync("gpg", ["--verify", join(out, "dists/stable/InRelease")], { stdio: "ignore" });
  const repeated = await publish({ ...resolved, sourceDir, out: join(dir, "repeat"), stateDir: out + ".state", releaseDate: "2027-01-02", gpgKeyId: "receiver@invalid" });
  assert.equal(repeated.action, "noop");
  execFileSync(process.execPath, ["scripts/receiver-index.mjs", "apt", receiver, out]);
  assert.match(await readFile(join(out, "index.html"), "utf8"), /new-package/);
});

