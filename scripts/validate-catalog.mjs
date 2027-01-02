// Validates catalog/<project>.json files (schema_version 1). Standard library only.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const APT_ARCHES = ["amd64", "arm64", "armhf", "i386"];
export const RPM_ARCHES = ["x86_64", "aarch64"];
export const APK_ARCHES = ["x86_64", "aarch64"];
// Nix systems are not architectures: the receiver writes one versions.json per package, keyed by these.
export const NIX_SYSTEMS = ["x86_64-linux", "aarch64-linux", "x86_64-darwin", "aarch64-darwin"];
// Scoop architecture names come from the manifest format, not from the release naming.
export const SCOOP_ARCHES = ["64bit", "32bit", "arm64"];
// Each configured channel validates against its own architecture vocabulary.
export const NPM_PLATFORMS = ["linux-x64", "linux-arm64", "linux-arm", "linux-ia32", "linux-riscv64", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64", "win32-ia32"];
export const PYPI_PLATFORMS = [
  "manylinux_2_17_x86_64.musllinux_1_2_x86_64", "manylinux_2_17_aarch64.musllinux_1_2_aarch64",
  "macosx_13_0_x86_64", "macosx_13_0_arm64", "win_amd64", "win_arm64", "win32",
];
export const OCI_PLATFORMS = ["amd64", "arm64"];
const NATIVE_CHANNELS = ["npm", "pypi", "oci", "aur"];
const CHANNELS = { apt: APT_ARCHES, rpm: RPM_ARCHES, apk: APK_ARCHES, nix: NIX_SYSTEMS, scoop: SCOOP_ARCHES,
  npm: NPM_PLATFORMS, pypi: PYPI_PLATFORMS, oci: OCI_PLATFORMS, aur: RPM_ARCHES };
const SIMPLE_NAME = /^[A-Za-z0-9._-]+$/;
const OWNER_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function checkKeys(obj, allowed, path, errors, optional = []) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key) && !optional.includes(key)) errors.push(`${path}: unknown key "${key}"`);
  }
  for (const key of allowed) {
    if (!(key in obj)) errors.push(`${path}: missing key "${key}"`);
  }
}

export function validateCatalog(catalog) {
  const errors = [];
  if (!isPlainObject(catalog)) return ["catalog: must be an object"];
  checkKeys(catalog, ["schema_version", "project", "repo", "checksums", "channels"], "catalog", errors, ["native_files", "testing"]);
  if (catalog.schema_version !== 1) errors.push("catalog.schema_version: must be 1");
  if (typeof catalog.project !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(catalog.project)) errors.push("catalog.project: must be a simple name");
  if (typeof catalog.repo !== "string" || !OWNER_REPO.test(catalog.repo)) errors.push("catalog.repo: must be owner/name");
  if (typeof catalog.checksums !== "string" || !SIMPLE_NAME.test(catalog.checksums)) errors.push("catalog.checksums: must be a simple file name");
  if (!isPlainObject(catalog.channels)) {
    errors.push("catalog.channels: must be an object");
    return errors;
  }
  const allowedChannels = Object.keys(CHANNELS);
  for (const name of Object.keys(catalog.channels)) {
    if (!allowedChannels.includes(name)) errors.push(`catalog.channels: unknown channel "${name}"`);
  }
  if (Object.keys(catalog.channels).length === 0) errors.push("catalog.channels: must contain at least one channel");
  for (const [name, arches] of Object.entries(CHANNELS)) {
    // Nix and Scoop release assets are named by platform only (sql-pipe-x86_64-linux), not by version.
    const versionInName = !["nix", "scoop", ...NATIVE_CHANNELS].includes(name);
    if (name in catalog.channels) validateChannel(catalog.channels[name], `catalog.channels.${name}`, arches, errors, versionInName, name);
  }
  if ("testing" in catalog && (!Array.isArray(catalog.testing) ||
      new Set(catalog.testing).size !== catalog.testing.length ||
      catalog.testing.some(name => name !== "oci" || !Object.hasOwn(catalog.channels, name)))) {
    errors.push("catalog.testing: must list unique configured channels supporting testing (oci)");
  }
  if ("native_files" in catalog) validateNativeFiles(catalog, errors);
  return errors;
}

function validateNativeFiles(catalog, errors) {
  const p = "catalog.native_files";
  const files = catalog.native_files;
  if (!isPlainObject(files)) return errors.push(`${p}: must be an object`);
  checkKeys(files, [], p, errors, ["licenses", "common", "by_asset"]);
  const checkNames = (names, path) => {
    if (!Array.isArray(names) || !names.length || !names.every(n =>
      typeof n === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n) && !n.endsWith(".") && n.toUpperCase() !== "LICENSE")) {
      errors.push(`${path}: must contain safe file names other than LICENSE`);
      return;
    }
    if (new Set(names.map(n => n.toUpperCase())).size !== names.length) errors.push(`${path}: duplicate file name`);
  };
  for (const key of ["licenses", "common"]) if (key in files) checkNames(files[key], `${p}.${key}`);
  const common = [...(Array.isArray(files.licenses) ? files.licenses : []), ...(Array.isArray(files.common) ? files.common : [])];
  const checkCollisions = (names, path) => {
    const strings = names.filter(n => typeof n === "string");
    if (new Set(strings.map(n => n.toUpperCase())).size !== strings.length) errors.push(`${path}: overlapping file names`);
  };
  checkCollisions(common, p);
  if ("by_asset" in files) {
    if (!isPlainObject(files.by_asset)) return errors.push(`${p}.by_asset: must be an object`);
    const binaries = new Set(NATIVE_CHANNELS.flatMap(n => Object.values(catalog.channels[n]?.assets ?? {})));
    for (const name of Object.keys(files.by_asset)) {
      if (!binaries.has(name)) errors.push(`${p}.by_asset: unknown binary "${name}"`);
      checkNames(files.by_asset[name], `${p}.by_asset.${name}`);
      if (Array.isArray(files.by_asset[name])) checkCollisions([...common, ...files.by_asset[name]], `${p}.by_asset.${name}`);
    }
    for (const name of binaries) if (!Object.hasOwn(files.by_asset, name)) errors.push(`${p}.by_asset: missing binary "${name}"`);
    checkCollisions([...new Set([...common, ...Object.values(files.by_asset).filter(Array.isArray).flat()])], p);
  }
}

function validateChannel(channel, p, archList, errors, versionInName = true, name) {
  if (!isPlainObject(channel)) return errors.push(`${p}: must be an object`);
  // architectures is an optional explicit subset for this channel; absent means every architecture of the channel.
  // description and license are manifest text for destinations that need it (Scoop).
  const required = ["repo", "package", "assets"];
  const optional = ["architectures", "description", "license"];
  if (NATIVE_CHANNELS.includes(name)) {
    required.push("description", "license");
    optional.splice(1, 2);
    if (name === "npm") optional.push("author", "keywords");
 if(name==="aur"){required.push("author");optional.push("manpage","previous_sha256");}
  }
  checkKeys(channel, required, p, errors, optional);
  if (typeof channel.repo !== "string" || !OWNER_REPO.test(channel.repo)) errors.push(`${p}.repo: must be owner/name`);
  const packagePattern = name === "npm" ? /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/ :
    NATIVE_CHANNELS.includes(name) ? /^[a-z0-9][a-z0-9._-]*$/ : SIMPLE_NAME;
  if (typeof channel.package !== "string" || !packagePattern.test(channel.package)) errors.push(`${p}.package: invalid package name`);
  if (name==="aur" && (typeof channel.author!=="string" || !/^[^<>\r\n]+ <[^<>\s]+@[^<>\s]+>$/.test(channel.author))) errors.push(`${p}.author: expected Name <email>`);
  if ("manpage" in channel && (typeof channel.manpage!=="string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.1\.gz$/.test(channel.manpage))) errors.push(`${p}.manpage: invalid compressed manual`);
  if ("previous_sha256" in channel && (typeof channel.previous_sha256!=="string" || !/^[0-9a-f]{64}$/.test(channel.previous_sha256))) errors.push(`${p}.previous_sha256: invalid digest`);
  if ("author" in channel && (typeof channel.author !== "string" || !channel.author.trim())) errors.push(`${p}.author: must be a non-empty string`);
  if ("keywords" in channel && (!Array.isArray(channel.keywords) || !channel.keywords.every(k => typeof k === "string" && k.trim()))) errors.push(`${p}.keywords: must be an array of non-empty strings`);
  for (const key of ["description", "license"]) {
    if (key in channel && (typeof channel[key] !== "string" || channel[key].trim() === "" || (NATIVE_CHANNELS.includes(name) && /[\r\n]/.test(channel[key])))) errors.push(`${p}.${key}: must be a non-empty string`);
  }
  if (!isPlainObject(channel.assets)) return errors.push(`${p}.assets: must be an object`);
  let arches = archList;
  if ("architectures" in channel) {
    const subset = channel.architectures;
    if (!Array.isArray(subset) || subset.length === 0) {
      errors.push(`${p}.architectures: must be a non-empty array`);
    } else {
      for (const arch of subset) {
        if (!archList.includes(arch)) errors.push(`${p}.architectures: unknown architecture "${arch}"`);
      }
      if (new Set(subset).size !== subset.length) errors.push(`${p}.architectures: duplicate architecture`);
      if (subset.every((arch) => archList.includes(arch))) arches = subset;
    }
  }
  for (const arch of Object.keys(channel.assets)) {
    if (!arches.includes(arch)) errors.push(`${p}.assets: unknown architecture "${arch}"`);
  }
  for (const arch of arches) {
    const template = channel.assets[arch];
    if (typeof template !== "string") {
      errors.push(`${p}.assets.${arch}: required string`);
      continue;
    }
    if (versionInName && !template.includes("{version}")) errors.push(`${p}.assets.${arch}: must contain {version}`);
    if (!SIMPLE_NAME.test(template.replaceAll("{version}", "0"))) errors.push(`${p}.assets.${arch}: must be a simple file name`);
  }
}

// CLI: node scripts/validate-catalog.mjs catalog/*.json
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let failed = false;
  for (const file of process.argv.slice(2)) {
    const errors = validateCatalog(JSON.parse(readFileSync(file, "utf8")));
    for (const e of errors) {
      console.error(`${file}: ${e}`);
      failed = true;
    }
  }
  process.exitCode = failed ? 1 : 0;
}
