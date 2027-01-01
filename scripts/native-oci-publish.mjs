// Publish a verified OCI context using the caller repository's GITHUB_TOKEN.
import { readFileSync } from "node:fs";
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
run("docker", ["buildx", "create", "--driver", "docker-container", "--use"]);
const native = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
if (!meta.platforms.includes(native)) throw new Error("cannot smoke-test an image for a different platform");
run("docker", ["buildx", "build", "--platform", native, "--load", "--tag", "native-package:smoke-test", context]);
run("docker", ["run", "--rm", "native-package:smoke-test", "--version"]);
const tagged = `${meta.image}:${meta.version}`;
run("docker", ["buildx", "build", "--platform", meta.platforms.join(","), "--push",
  "--label", `org.opencontainers.image.source=https://github.com/${meta.repo}`,
  "--label", `org.opencontainers.image.version=${meta.version}`,
  "--label", `org.opencontainers.image.licenses=${meta.license}`, "--tag", tagged, context]);
if (track === "stable") {
  const latest = run("gh", ["api", `repos/${meta.repo}/releases/latest`, "--jq", ".tag_name"], { stdio: ["ignore", "pipe", "inherit"] });
  if (latest === `v${meta.version}`) run("docker", ["buildx", "imagetools", "create", "--tag", `${meta.image}:latest`, tagged]);
}
