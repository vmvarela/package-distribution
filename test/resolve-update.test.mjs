import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("../scripts/resolve-update.sh", import.meta.url));

function resolveUpdate({ channel = "apt", receiver = "vmvarela/apt-packages", ...overrides }) {
  const dir = mkdtempSync(join(tmpdir(), "resolve-update-"));
  const output = join(dir, "outputs");
  try {
    writeFileSync(output, "");
    writeFileSync(join(dir, "gh"), '#!/bin/sh\n[ "$2" = repos/vmvarela/sql-pipe/releases/latest ] || exit 1\necho v9.8.7\n', { mode: 0o755 });
    const result = spawnSync("bash", [script, channel, receiver], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: dir + ":" + process.env.PATH,
        GITHUB_OUTPUT: output,
        EVENT_ACTION: "update-package",
        EVENT_PACKAGE: "sql-pipe",
        INPUT_PACKAGE: "",
        REQUESTED_VERSION: "v1.2.3",
        ...overrides,
      },
    });
    return { ...result, outputs: readFileSync(output, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const [channel, receiver] of [
  ["apt", "apt-packages"], ["rpm", "rpm-packages"], ["apk", "apk-packages"],
  ["nix", "nix-packages"], ["scoop", "scoop-bucket"],
]) {
  test(`generic dispatch resolves ${channel}`, () => {
    const result = resolveUpdate({ channel, receiver: "vmvarela/" + receiver });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.outputs, /^target=sql-pipe\n/);
    assert.match(result.outputs, /\nversion=1\.2\.3\n$/);
  });
}

test("legacy dispatch and manual input still resolve", () => {
  const legacy = resolveUpdate({ EVENT_ACTION: "update-sql-pipe", EVENT_PACKAGE: "damas" });
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.match(legacy.outputs, /^target=sql-pipe\n/);
  const manual = resolveUpdate({ EVENT_ACTION: "", INPUT_PACKAGE: "sql-pipe", REQUESTED_VERSION: "" });
  assert.equal(manual.status, 0, manual.stderr);
  assert.match(manual.outputs, /\nversion=9\.8\.7\n$/);
});

for (const [name, overrides, error] of [
  ["missing project", { EVENT_PACKAGE: "" }, /Invalid catalog project ID/],
  ["path injection", { EVENT_PACKAGE: "../sql-pipe" }, /Invalid catalog project ID/],
  ["unknown project", { EVENT_PACKAGE: "not-in-the-catalog" }, /not in the pinned catalog/],
  ["wrong receiver", { receiver: "vmvarela/rpm-packages" }, /not configured/],
  ["missing channel", { EVENT_PACKAGE: "ghoten", channel: "rpm", receiver: "vmvarela/rpm-packages" }, /not configured/],
  ["missing version", { REQUESTED_VERSION: "" }, /requires a version/],
  ["prerelease", { REQUESTED_VERSION: "v1.2.3-rc.1" }, /Expected a stable version/],
]) {
  test(`rejects ${name} without writing outputs`, () => {
    const result = resolveUpdate(overrides);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
    assert.equal(result.outputs, "");
  });
}
