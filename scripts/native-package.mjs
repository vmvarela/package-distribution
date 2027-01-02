// Stage native npm packages, PyPI wheels, or OCI build contexts from a verified release.
// The catalog owns platform mappings; project repositories own release production and auth.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { EXIT, PublishError, downloadRelease, parseSha256Sums, releaseTrack, sha256 } from "./apt-publish.mjs";
import { validateCatalog } from "./validate-catalog.mjs";

const NATIVE = ["npm", "pypi", "oci"];
const template = new URL("./templates/Dockerfile", import.meta.url);

function validate(catalog, channelName, version) {
  const track = releaseTrack(version);
  const errors = validateCatalog(catalog);
  if (errors.length) throw new PublishError(errors.join("; "), EXIT.tool);
  if (!NATIVE.includes(channelName) || (track === "stable" && !catalog.channels[channelName])) {
    throw new PublishError(`channel not configured: ${channelName}`, EXIT.tool);
  }
  return { channel: catalog.channels[channelName], track, enabled: track === "stable" || (catalog.testing ?? []).includes(channelName) };
}

function packagePlan(catalog, channel, version) {
  const config = catalog.native_files ?? {};
  const binaries = new Map();
  const support = new Map();
  for (const [platform, pattern] of Object.entries(channel.assets)) {
    binaries.set(platform, pattern.replaceAll("{version}", version));
    support.set(platform, [...(config.common ?? []), ...(config.by_asset?.[pattern] ?? [])]);
  }
  const licenses = config.licenses ?? [];
  const names = [...new Set([...binaries.values(), ...licenses, ...[...support.values()].flat()])];
  return { binaries, support, licenses, names };
}

async function verifiedAssets(catalog, sourceDir, names) {
  const sums = parseSha256Sums(await readFile(join(sourceDir, catalog.checksums), "utf8"));
  const assets = new Map();
  for (const name of names) {
    let bytes;
    try { bytes = await readFile(join(sourceDir, name)); }
    catch { throw new PublishError(`missing asset: ${name}`, EXIT.verify); }
    if (!bytes.length || sums.get(name) !== sha256(bytes)) {
      throw new PublishError(`sha256 mismatch or missing checksum: ${name}`, EXIT.verify);
    }
    assets.set(name, bytes);
  }
  return assets;
}

async function writeFiles(dir, files) {
  if (!files.size) return;
  await mkdir(dir, { recursive: true });
  for (const [name, bytes] of files) await writeFile(join(dir, name), bytes);
}

const json = (value) => JSON.stringify(value, null, 2) + "\n";
const executable = (name, platform) => platform.startsWith("win") ? `${name}.exe` : name;

async function npmPackage(catalog, channel, version, out, licenses, assets, support) {
  const bins = {};
  await mkdir(join(out, "bin", "native"), { recursive: true });
  for (const [platform, bytes] of assets) {
    const name = `${platform}${platform.startsWith("win") ? ".exe" : ""}`;
    bins[platform] = name;
    await writeFile(join(out, "bin", "native", name), bytes, { mode: 0o755 });
  }
  const homepage = `https://github.com/${catalog.repo}`;
  const manifest = {
    name: channel.package, version, description: channel.description, license: channel.license,
    repository: { type: "git", url: `git+https://github.com/${channel.repo}.git` }, homepage, bugs: `${homepage}/issues`,
    bin: { [catalog.project]: "bin/launcher.js" }, files: ["bin/", "support/"], engines: { node: ">=18" },
    ...(channel.keywords ? { keywords: channel.keywords } : {}),
    ...(channel.author ? { author: channel.author } : {}),
  };
  await writeFile(join(out, "package.json"), json(manifest));
  await writeFile(join(out, "LICENSE"), licenses.get("LICENSE"));
  const companions = new Map([...licenses, ...[...support.values()].flatMap(files => [...files])]);
  companions.delete("LICENSE");
  await writeFiles(join(out, "support"), companions);
  const launcher = `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const binaries = ${json(bins)};
const platform = process.platform + "-" + process.arch;
if (!Object.hasOwn(binaries, platform)) {
  console.error(${JSON.stringify(catalog.project)} + ": unsupported platform " + platform);
  process.exit(1);
}
const result = spawnSync(path.join(__dirname, "native", binaries[platform]), process.argv.slice(2), { stdio: "inherit" });
if (result.error) { console.error(result.error.message); process.exit(1); }
process.exit(result.status === null ? 1 : result.status);
`;
  await writeFile(join(out, "bin", "launcher.js"), launcher, { mode: 0o755 });
}

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (result.error || result.status !== 0) throw new PublishError(`${cmd} failed: ${result.error?.message ?? result.status}`, EXIT.tool);
}

async function pythonWheels(catalog, channel, version, out, licenses, assets, support) {
  const name = `${channel.package.replace(/[-_.]+/g, "_")}-${version}`;
  for (const [platform, bytes] of assets) {
    const tmp = await mkdtemp(join(tmpdir(), "native-wheel-"));
    try {
      const root = join(tmp, name);
      const info = join(root, `${name}.dist-info`);
      const scripts = join(root, `${name}.data`, "scripts");
      await mkdir(join(info, "licenses"), { recursive: true });
      await mkdir(scripts, { recursive: true });
      await writeFile(join(scripts, executable(catalog.project, platform)), bytes, { mode: 0o755 });
      await writeFiles(join(info, "licenses"), licenses);
      await writeFiles(join(root, `${name}.data`, "data", "share", catalog.project), support.get(platform));
      const metadata = [
        "Metadata-Version: 2.4", `Name: ${channel.package}`, `Version: ${version}`,
        `Summary: ${channel.description}`, `License-Expression: ${channel.license}`, ...[...licenses.keys()].map(file => `License-File: ${file}`),
        `Project-URL: Homepage, https://github.com/${catalog.repo}`,
        `Project-URL: Issues, https://github.com/${catalog.repo}/issues`,
        "Description-Content-Type: text/plain", "", channel.description, "",
      ].join("\n");
      await writeFile(join(info, "METADATA"), metadata);
      await writeFile(join(info, "WHEEL"), ["Wheel-Version: 1.0", "Generator: package-distribution", "Root-Is-Purelib: false",
        ...platform.split(".").map(p => `Tag: py3-none-${p}`), ""].join("\n"));
      run(process.env.PYTHON || "python", ["-m", "wheel", "pack", root, "--dest-dir", resolve(out)]);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }
}

async function ociContext(catalog, channel, version, out, licenses, assets, support) {
  for (const [arch, bytes] of assets) {
    const dir = join(out, "binaries", arch);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, catalog.project), bytes, { mode: 0o755 });
    if (catalog.project !== "entrypoint") await symlink(catalog.project, join(dir, "entrypoint"));
    const root = join(out, "support", arch);
    await writeFiles(root, new Map([["LICENSE", licenses.get("LICENSE")]]));
    const companions = new Map([...licenses, ...support.get(arch)]);
    companions.delete("LICENSE");
    await writeFiles(join(root, "usr", "share", "native-package"), companions);
  }
  await writeFile(join(out, "Dockerfile"), await readFile(template));
  await writeFile(join(out, "LICENSE"), licenses.get("LICENSE"));
  await writeFile(join(out, "image.json"), json({
    image: `ghcr.io/${channel.repo.toLowerCase()}`, version, repo: catalog.repo,
    license: channel.license, platforms: [...assets.keys()].map(arch => `linux/${arch}`),
  }));
}

export async function stage({ catalog, channelName, version, sourceDir, out, licensePath }) {
  const { channel, enabled } = validate(catalog, channelName, version);
  if (!enabled) throw new PublishError(`testing not configured: ${channelName}`, EXIT.tool);
  const plan = packagePlan(catalog, channel, version);
  const files = await verifiedAssets(catalog, sourceDir, plan.names);
  const select = names => new Map(names.map(name => [name, files.get(name)]));
  const assets = new Map([...plan.binaries].map(([platform, name]) => [platform, files.get(name)]));
  const support = new Map([...plan.support].map(([platform, names]) => [platform, select(names)]));
  const license = await readFile(licensePath);
  if (!license.length) throw new PublishError("empty license file", EXIT.verify);
  const licenses = new Map([["LICENSE", license], ...select(plan.licenses)]);
  if (existsSync(out) && (await readdir(out)).length) throw new PublishError("output must be empty", EXIT.tool);
  await mkdir(out, { recursive: true });
  if (channelName === "npm") await npmPackage(catalog, channel, version, out, licenses, assets, support);
  if (channelName === "pypi") await pythonWheels(catalog, channel, version, out, licenses, assets, support);
  if (channelName === "oci") await ociContext(catalog, channel, version, out, licenses, assets, support);
}

export function parseArgs(argv, keys) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].slice(2);
    if (!argv[i].startsWith("--") || !keys.includes(key) || !argv[i+1] || key in args) {
      throw new PublishError(`invalid argument: ${argv[i]}`, EXIT.tool);
    }
    args[key] = argv[i+1];
  }
  for (const key of keys) if (!args[key]) throw new PublishError(`missing --${key}`, EXIT.tool);
  return args;
}

async function main(argv) {
  const a = parseArgs(argv, ["catalog", "channel", "version", "source", "out", "license"]);
  const catalog = JSON.parse(await readFile(a.catalog, "utf8"));
  const { channel, track, enabled } = validate(catalog, a.channel, a.version);
  if (!enabled) {
    if (a.channel !== "oci") throw new PublishError(`testing not configured: ${a.channel}`, EXIT.tool);
    console.log(`Testing not configured for ${catalog.project}/${a.channel}; skipping.`);
    return;
  }
  const github = a.source === "github";
  const names = [catalog.checksums, ...packagePlan(catalog, channel, a.version).names];
  const sourceDir = github ? await downloadRelease({ repo: catalog.repo, version: a.version, names, track }) : a.source;
  try {
    await stage({ catalog, channelName: a.channel, version: a.version, sourceDir, out: a.out, licensePath: a.license });
    if (process.env.GITHUB_OUTPUT) await writeFile(process.env.GITHUB_OUTPUT, "prepared=true\n", { flag: "a" });
  } finally { if (github) await rm(sourceDir, { recursive: true, force: true }); }
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(err => { console.error(err.message); process.exitCode = err.exitCode ?? EXIT.tool; });
}
