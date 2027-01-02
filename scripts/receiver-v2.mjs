// Validate an authenticated repository_dispatch before any publisher or signing key is used.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { validateCatalog } from "./validate-catalog.mjs";

const CHANNELS = new Set(["apt", "rpm", "apk", "nix", "scoop"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const FIELDS = ["package", "version", "track", "channel", "catalog", "catalog_sha256"];

export function resolveEnvelope(event, { channel, track, receiver, actor }) {
  if (!CHANNELS.has(channel) || track !== "stable" || !REPO.test(receiver)) throw new Error("unsupported receiver contract");
  const actors = (actor ?? "").split(",");
  if (actors.length > 10 || actors.some(login => !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/.test(login)) ||
      event.action !== "distribute-package" || !actors.includes(event.sender?.login)) throw new Error("unauthorized distribution event");
  const p = event.client_payload;
  if (!p || Object.keys(p).length !== FIELDS.length || FIELDS.some(k => typeof p[k] !== "string")) throw new Error("invalid envelope fields");
  if (p.channel !== channel || p.track !== track || !NAME.test(p.package) || !VERSION.test(p.version)) throw new Error("invalid route or stable version");
  if (Buffer.byteLength(p.catalog) > 16 * 1024 || createHash("sha256").update(p.catalog).digest("hex") !== p.catalog_sha256) {
    throw new Error("catalog size or SHA-256 mismatch");
  }
  const catalog = JSON.parse(p.catalog);
  const errors = validateCatalog(catalog);
  if (errors.length) throw new Error(errors.join("; "));
  if (catalog.project !== p.package || !REPO.test(catalog.repo) || !NAME.test(catalog.checksums) ||
      Object.keys(catalog.channels).length !== 1 || catalog.channels[channel]?.repo !== receiver ||
      !NAME.test(catalog.channels[channel].package) ||
      Object.values(catalog.channels[channel].assets).some(name => !NAME.test(name.replaceAll("{version}", "0")))) {
    throw new Error("catalog does not match the authenticated receiver route");
  }
  if (catalog.testing || catalog.native_files) throw new Error("unexpected native distribution fields");
  const probeArch = channel === "apt" ? "amd64" : ["rpm", "apk"].includes(channel) ? "x86_64" : null;
  if (probeArch && !catalog.channels[channel].assets[probeArch]) throw new Error("signed receiver requires a host-architecture asset for the installation probe");
  return { catalog, version: p.version, package: catalog.channels[channel].package };
}

async function main() {
  const { GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GITHUB_OUTPUT, RECEIVER_ACTOR, RECEIVER_CHANNEL, RECEIVER_TRACK, CATALOG_FILE } = process.env;
  const event = JSON.parse(await readFile(GITHUB_EVENT_PATH, "utf8"));
  const resolved = resolveEnvelope(event, { channel: RECEIVER_CHANNEL, track: RECEIVER_TRACK, receiver: GITHUB_REPOSITORY, actor: RECEIVER_ACTOR });
  await writeFile(CATALOG_FILE, JSON.stringify(resolved.catalog) + "\n", { flag: "wx" });
  await writeFile(GITHUB_OUTPUT, `version=${resolved.version}\npackage=${resolved.package}\n`, { flag: "a" });
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err.message); process.exitCode = 1; });
}

