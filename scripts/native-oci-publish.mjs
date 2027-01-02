// Publish a verified OCI context using the caller repository's GITHUB_TOKEN.
import { readFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { releaseTrack } from "./apt-publish.mjs";

const context = process.argv[2];
if (!context || !process.env.GH_TOKEN || !process.env.GITHUB_ACTOR) throw new Error("context, GH_TOKEN and GITHUB_ACTOR required");
const meta = JSON.parse(readFileSync(join(context, "image.json"), "utf8"));
const track = releaseTrack(meta.version);
if (!/^ghcr\.io\/[a-z0-9._-]+\/[a-z0-9._-]+$/.test(meta.image) ||
    !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(meta.repo) ||
    !Array.isArray(meta.platforms) || !meta.platforms.length ||
    meta.platforms.some(p => !["linux/amd64", "linux/arm64"].includes(p))) throw new Error("invalid image metadata");
function run(command, args, opts = {}) {
  const r = spawnSync(command, args, { stdio: "inherit", ...opts });
  if (r.error || r.status !== 0) throw new Error(`${command} failed: ${r.error?.message ?? r.status}`);
  return r.stdout?.toString().trim();
}
run("docker", ["login", "ghcr.io", "-u", process.env.GITHUB_ACTOR, "--password-stdin"], {
  input: process.env.GH_TOKEN, stdio: ["pipe", "inherit", "inherit"],
});
const checksumBinding = process.env.DISTRIBUTION_CHECKSUMS_SHA256;
const catalogBinding = process.env.DISTRIBUTION_CATALOG_SHA256;
const bound = checksumBinding !== undefined || catalogBinding !== undefined;
if (bound && (!/^[0-9a-f]{64}$/.test(checksumBinding ?? "") || !/^[0-9a-f]{64}$/.test(catalogBinding ?? ""))) throw new Error("invalid OCI publication binding");
const tagged = `${meta.image}:${meta.version}`;

function inspectDigest(ref) {
  const result = spawnSync("docker", ["buildx", "imagetools", "inspect", ref, "--format", "{{json .Manifest}}"], { encoding: "utf8" });
  if (result.status !== 0) {
    if (/manifest unknown|not found/i.test(result.stderr ?? "") && !/denied|unauthorized|authentication/i.test(result.stderr ?? "")) return null;
    throw new Error(`registry lookup failed: ${result.stderr ?? result.error}`);
  }
  const { digest } = JSON.parse(result.stdout);
  if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? "")) throw new Error("invalid registry manifest digest");
  return digest;
}
function verifyRegistryBinding(digest) {
  const raw = run("docker", ["buildx", "imagetools", "inspect", "--raw", `${meta.image}@${digest}`], { stdio: ["ignore", "pipe", "inherit"] });
  const annotations = JSON.parse(raw).annotations ?? {};
  if (annotations["io.gh-distribute.checksums-sha256"] !== checksumBinding ||
      annotations["io.gh-distribute.catalog-sha256"] !== catalogBinding) {
    throw new Error("OCI version already exists with different or unverified distribution binding");
  }
}

let digest = bound ? inspectDigest(tagged) : null;
if (digest) verifyRegistryBinding(digest);
else {
  run("docker", ["buildx", "create", "--driver", "docker-container", "--use"]);
  const native = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
  if (!meta.platforms.includes(native)) throw new Error("cannot smoke-test an image for a different platform");
  run("docker", ["buildx", "build", "--platform", native, "--load", "--tag", "native-package:smoke-test", context]);
  run("docker", ["run", "--rm", "native-package:smoke-test", "--version"]);
  const annotations = bound ? ["--annotation", `index:io.gh-distribute.checksums-sha256=${checksumBinding}`,
    "--annotation", `index:io.gh-distribute.catalog-sha256=${catalogBinding}`] : [];
  run("docker", ["buildx", "build", "--platform", meta.platforms.join(","), "--push", ...annotations,
    "--label", `org.opencontainers.image.source=https://github.com/${meta.repo}`,
    "--label", `org.opencontainers.image.version=${meta.version}`,
    "--label", `org.opencontainers.image.licenses=${meta.license}`, "--tag", tagged, context]);
  if (bound) {
    digest = inspectDigest(tagged);
    if (!digest) throw new Error("pushed OCI version not found");
    verifyRegistryBinding(digest);
  }
}

if (track === "stable") {
  const latest = run("gh", ["api", `repos/${meta.repo}/releases/latest`, "--jq", ".tag_name"], { stdio: ["ignore", "pipe", "inherit"] });
  if (latest === `v${meta.version}` && (!bound || inspectDigest(`${meta.image}:latest`) !== digest)) {
    run("docker", ["buildx", "imagetools", "create", "--tag", `${meta.image}:latest`, bound ? `${meta.image}@${digest}` : tagged]);
  }
}

if (bound && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `digest=${digest}\n`);
