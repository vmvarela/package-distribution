// Validate an authenticated repository_dispatch before any publisher or signing key is used.
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { downloadRelease, releaseTrack, parseSha256Sums } from "./apt-publish.mjs";
import { pathToFileURL } from "node:url";
import { validateCatalog } from "./validate-catalog.mjs";

const CHANNELS = new Set(["apt", "rpm", "apk", "nix", "scoop"]);
const NATIVE = new Set(["npm", "pypi", "oci", "aur"]);
const maturity = version => releaseTrack(version) === "stable" ? "stable" : version.includes("-alpha.") ? "unstable" : "testing";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const FIELDS = ["package", "version", "track", "channel", "catalog", "catalog_sha256", "checksums_sha256"];

export function resolveEnvelope(event, { channel, track, receiver, actor }) {
  const native = NATIVE.has(channel);
  if ((!CHANNELS.has(channel) && !native) || !["stable","testing","unstable"].includes(track) || (track !== "stable" && channel !== "oci") || !REPO.test(receiver)) throw new Error("unsupported receiver contract");
  const actors = (actor ?? "").split(",");
  if (actors.length > 10 || actors.some(login => !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/.test(login)) ||
      event.action !== (native ? "distribute-native" : "distribute-package") || !actors.includes(event.sender?.login)) throw new Error("unauthorized distribution event");
  const p = event.client_payload;
  if (!p || Object.keys(p).length !== FIELDS.length || FIELDS.some(k => typeof p[k] !== "string")) throw new Error("invalid envelope fields");
  if (p.channel !== channel || p.track !== track || !NAME.test(p.package) || maturity(p.version) !== track || !/^[0-9a-f]{64}$/.test(p.checksums_sha256)) throw new Error("invalid route or stable version/preview track");
  if (Buffer.byteLength(p.catalog) > 16 * 1024 || createHash("sha256").update(p.catalog).digest("hex") !== p.catalog_sha256) {
    throw new Error("catalog size or SHA-256 mismatch");
  }
  const catalog = JSON.parse(p.catalog);
  const errors = validateCatalog(catalog);
  if (errors.length) throw new Error(errors.join("; "));
  if (catalog.project !== p.package || !REPO.test(catalog.repo) || !NAME.test(catalog.checksums) ||
      Object.keys(catalog.channels).length !== 1 || !catalog.channels[channel] ||
      (channel === "oci" ? !REPO.test(catalog.channels.oci.repo) || catalog.channels.oci.repo.split("/")[0].toLowerCase() !== receiver.split("/")[0].toLowerCase() : catalog.channels[channel].repo !== receiver) ||
      (!native && !NAME.test(catalog.channels[channel].package)) ||
      Object.values(catalog.channels[channel].assets).some(name => !NAME.test(name.replaceAll("{version}", "0")))) {
    throw new Error("catalog does not match the authenticated receiver route");
  }
  if (!native && (catalog.testing || catalog.native_files)) throw new Error("unexpected native distribution fields");
  if (track !== "stable" && !catalog.testing?.includes(channel)) throw new Error("preview registry channel not enabled");
  const probeArch = channel === "apt" ? "amd64" : ["rpm", "apk"].includes(channel) ? "x86_64" : null;
  if (probeArch && !catalog.channels[channel].assets[probeArch]) throw new Error("signed receiver requires a host-architecture asset for the installation probe");
  return { catalog, version: p.version, package: catalog.channels[channel].package, checksumSHA256: p.checksums_sha256, catalogSHA256: p.catalog_sha256 };
}

const hash = data => createHash("sha256").update(data).digest("hex");

export async function verifySourceManifest(resolved, sourceDir) {
  const sums = await readFile(join(sourceDir, resolved.catalog.checksums));
  if (hash(sums) !== resolved.checksumSHA256) throw new Error("release checksum manifest changed after distribution was planned");
  if (Object.keys(resolved.catalog.channels).some(channel => NATIVE.has(channel))) {
    const listed = parseSha256Sums(sums.toString("utf8"));
    if (listed.get("LICENSE") !== hash(await readFile(join(sourceDir, "LICENSE")))) throw new Error("release LICENSE checksum mismatch");
  }
}

export async function downloadVerifiedRelease(resolved, channel) {
  const { catalog, version } = resolved;
  const names = [catalog.checksums, ...Object.values(catalog.channels[channel].assets).map(name => name.replaceAll("{version}", version))];
  if (NATIVE.has(channel)) names.push("LICENSE", ...(catalog.native_files?.licenses ?? []), ...(catalog.native_files?.common ?? []), ...Object.values(catalog.native_files?.by_asset ?? {}).flat());
  if(channel==="aur" && catalog.channels.aur.manpage) names.push(catalog.channels.aur.manpage);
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
  if (!["scoop", "nix", "npm", "pypi", "oci", "aur"].includes(channel)) throw new Error("unsupported receiver simulation");
  const project = "receiver-fixture", sourceDir = await mkdtemp(join(tmpdir(), "receiver-fixture-"));
  const native = NATIVE.has(channel);
  const arch = { scoop: "64bit", nix: "x86_64-linux", npm: "linux-x64", pypi: "manylinux_2_17_x86_64.musllinux_1_2_x86_64", oci: "amd64", aur:"x86_64" }[channel];
  const asset = project + (channel === "scoop" ? "-windows-amd64.exe" : "-linux-amd64");
  const body = "local receiver fixture";
  let sums = `${hash(body)}  ${asset}\n`;
  if (native) {
    for (const [name, data] of [["LICENSE","fixture primary license"],["NOTICE.txt","fixture notice"],["relink.o","fixture target object"]]) {
      await writeFile(join(sourceDir, name), data);
      sums += `${hash(data)}  ${name}\n`;
    }
  }
  await writeFile(join(sourceDir, asset), body);
  await writeFile(join(sourceDir, "sha256sums.txt"), sums);
  const catalog = JSON.stringify({ schema_version: 1, project, repo: "fixture/project", checksums: "sha256sums.txt", channels: {
    [channel]: { repo: receiver, package: project, assets: { [arch]: asset }, architectures: [arch], ...(channel === "scoop" || native ? { description: "Fixture", license: "MIT" } : {}), ...(channel==="aur"?{author:"Fixture <fixture@example.com>"}:{}) },
  }, ...(native ? { native_files: { common: ["NOTICE.txt"], by_asset: { [asset]: ["relink.o"] } } } : {}) });
  return { sourceDir, event: { action: native ? "distribute-native" : "distribute-package", sender: { login: actor }, client_payload: {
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
  if (NATIVE.has(RECEIVER_CHANNEL) && process.env.NATIVE_PLAN_FILE) {
    await writeFile(process.env.NATIVE_PLAN_FILE, JSON.stringify({ ...resolved, channel: RECEIVER_CHANNEL, track: RECEIVER_TRACK }) + "\n", { flag: "wx" });
  }
  const registry = RECEIVER_CHANNEL === "oci" ? resolved.catalog.channels.oci.repo.toLowerCase() : resolved.package;
  await writeFile(GITHUB_OUTPUT, `version=${resolved.version}\npackage=${resolved.package}\nsource=${dir}\nproject=${resolved.catalog.project}\nsource_repo=${resolved.catalog.repo}\nregistry=${registry}\nchecksums_sha256=${resolved.checksumSHA256}\ncatalog_sha256=${resolved.catalogSHA256}\n`, { flag: "a" });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err.message); process.exitCode = 1; });
}

