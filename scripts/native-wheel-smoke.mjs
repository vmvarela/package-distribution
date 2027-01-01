// Test the shared PyPI packager and installer with a caller's native CI executable.
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { sha256 } from "./apt-publish.mjs";
import { parseArgs, stage } from "./native-package.mjs";
const args = parseArgs(process.argv.slice(2), ["catalog", "binary", "license"]);
const catalog = JSON.parse(await readFile(args.catalog, "utf8"));
// This smoke test has only a CI executable, not release companion assets.
// The production staging path never removes catalog requirements.
delete catalog.native_files;
const channel = catalog.channels.pypi;
const platforms = {
  "linux-x64": "manylinux_2_17_x86_64.musllinux_1_2_x86_64",
  "linux-arm64": "manylinux_2_17_aarch64.musllinux_1_2_aarch64",
  "darwin-x64": "macosx_13_0_x86_64", "darwin-arm64": "macosx_13_0_arm64",
  "win32-x64": "win_amd64", "win32-arm64": "win_arm64", "win32-ia32": "win32",
};
const platform = platforms[`${process.platform}-${process.arch}`];
const version = "0.0.0";
if (!channel?.assets[platform]) throw new Error("no wheel for this runner");
const asset = channel.assets[platform].replaceAll("{version}", version);
channel.architectures = [platform];
channel.assets = { [platform]: channel.assets[platform] };
const tmp = await mkdtemp(join(tmpdir(), "wheel-smoke-"));
const python = process.env.PYTHON || "python";
function run(cmd, params) {
  const r = spawnSync(cmd, params, { stdio: "inherit" });
  if (r.error || r.status !== 0) throw new Error(`${cmd} failed: ${r.error?.message ?? r.status}`);
}
try {
  const source = join(tmp, "assets");
  const out = join(tmp, "wheels");
  await mkdir(source);
  const bytes = await readFile(args.binary);
  await writeFile(join(source, asset), bytes);
  await writeFile(join(source, catalog.checksums), `${sha256(bytes)}  ${asset}\n`);
  await stage({ catalog, channelName: "pypi", version, sourceDir: source, out, licensePath: args.license });
  const venv = join(tmp, "venv");
  run(python, ["-m", "venv", venv]);
  const scripts = join(venv, process.platform === "win32" ? "Scripts" : "bin");
  run(join(scripts, process.platform === "win32" ? "python.exe" : "python"),
    ["-m", "pip", "install", "--no-index", "--find-links", out, `${channel.package}==${version}`]);
  run(join(scripts, catalog.project + (process.platform === "win32" ? ".exe" : "")), ["--version"]);
} finally { await rm(tmp, { recursive: true, force: true }); }
