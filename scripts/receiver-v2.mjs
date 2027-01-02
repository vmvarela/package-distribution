// Validate an authenticated repository_dispatch before any publisher or signing key is used.
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { downloadRelease, releaseTrack } from "./apt-publish.mjs";
import { pathToFileURL } from "node:url";
import { validateCatalog } from "./validate-catalog.mjs";

const CHANNELS = new Set(["apt", "rpm", "apk", "nix", "scoop"]);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const FIELDS = ["package", "version", "track", "channel", "catalog", "catalog_sha256", "checksums_sha256"];

export function resolveEnvelope(event, { channel, track, receiver, actor }) {
  if (!CHANNELS.has(channel) || track !== "stable" || !REPO.test(receiver)) throw new Error("unsupported receiver contract");
  const actors = (actor ?? "").split(",");
  if (actors.length > 10 || actors.some(login => !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/.test(login)) ||
      event.action !== "distribute-package" || !actors.includes(event.sender?.login)) throw new Error("unauthorized distribution event");
  const p = event.client_payload;
  if (!p || Object.keys(p).length !== FIELDS.length || FIELDS.some(k => typeof p[k] !== "string")) throw new Error("invalid envelope fields");
  if (p.channel !== channel || p.track !== track || !NAME.test(p.package) || !VERSION.test(p.version) || !/^[0-9a-f]{64}$/.test(p.checksums_sha256)) throw new Error("invalid route or stable version");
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
  return { catalog, version: p.version, package: catalog.channels[channel].package, checksumSHA256: p.checksums_sha256 };
}

const hash = data => createHash("sha256").update(data).digest("hex");

export async function verifySourceManifest(resolved, sourceDir) {
  const sums = await readFile(join(sourceDir, resolved.catalog.checksums));
  if (hash(sums) !== resolved.checksumSHA256) throw new Error("release checksum manifest changed after distribution was planned");
}

export async function downloadVerifiedRelease(resolved, channel) {
  const { catalog, version } = resolved;
  const names = [catalog.checksums, ...Object.values(catalog.channels[channel].assets).map(name => name.replaceAll("{version}", version))];
  const dir = await downloadRelease({ repo: catalog.repo, version, names: [...new Set(names)], track: releaseTrack(version) });
  try {
    await verifySourceManifest(resolved, dir);
    return dir;
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}

// Used only by the hosted read-only workflow_call simulation. The same envelope
// validation, manifest verification, and real publisher stage consume this fixture.
async function fixture(channel, receiver, actor) {
  if (!["scoop", "nix"].includes(channel)) throw new Error("unsupported receiver simulation");
  const project = "receiver-fixture", sourceDir = await mkdtemp(join(tmpdir(), "receiver-fixture-"));
  const [arch, asset] = channel === "scoop" ? ["64bit", project + "-windows-amd64.exe"] : ["x86_64-linux", project + "-linux-amd64"];
  const body = "local receiver fixture";
  const sums = `${hash(body)}  ${asset}\n`;
  await writeFile(join(sourceDir, asset), body);
  await writeFile(join(sourceDir, "sha256sums.txt"), sums);
  const catalog = JSON.stringify({ schema_version: 1, project, repo: "fixture/project", checksums: "sha256sums.txt", channels: {
    [channel]: { repo: receiver, package: project, assets: { [arch]: asset }, architectures: [arch], ...(channel === "scoop" ? { description: "Fixture", license: "MIT" } : {}) },
  } });
  return { sourceDir, event: { action: "distribute-package", sender: { login: actor }, client_payload: {
    package: project, version: "1.2.3", track: "stable", channel, catalog, catalog_sha256: hash(catalog), checksums_sha256: hash(sums),
  } } };
}

async function main() {
  const { GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GITHUB_OUTPUT, GITHUB_EVENT_NAME, RECEIVER_ACTOR, RECEIVER_CHANNEL, RECEIVER_TRACK, CATALOG_FILE, RECEIVER_SIMULATE } = process.env;
  const simulate = RECEIVER_SIMULATE === "true";
  if (simulate && (GITHUB_REPOSITORY !== "vmvarela/package-distribution" || GITHUB_EVENT_NAME !== "pull_request")) {
    throw new Error("simulation is restricted to package-distribution pull-request CI");
  }
  const supplied = simulate ? await fixture(RECEIVER_CHANNEL, GITHUB_REPOSITORY, RECEIVER_ACTOR) :
    { event: JSON.parse(await readFile(GITHUB_EVENT_PATH, "utf8")) };
  const resolved = resolveEnvelope(supplied.event, { channel: RECEIVER_CHANNEL, track: RECEIVER_TRACK, receiver: GITHUB_REPOSITORY, actor: RECEIVER_ACTOR });
  const dir = simulate ? supplied.sourceDir : await downloadVerifiedRelease(resolved, RECEIVER_CHANNEL);
  await verifySourceManifest(resolved, dir);
  await writeFile(CATALOG_FILE, JSON.stringify(resolved.catalog) + "\n", { flag: "wx" });
  await writeFile(GITHUB_OUTPUT, `version=${resolved.version}\npackage=${resolved.package}\nsource=${dir}\n`, { flag: "a" });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err.message); process.exitCode = 1; });
}

