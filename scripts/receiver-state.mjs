import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sha256 } from "./apt-publish.mjs";
const read = async (p) =>
  readFile(p).catch((e) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
const json = async (p) => {
  const b = await read(p);
  return b ? JSON.parse(b) : null;
};
const dirs = async (p) =>
  (
    await readdir(p, { withFileTypes: true }).catch((e) => {
      if (e.code === "ENOENT") return [];
      throw e;
    })
  )
    .filter((x) => x.isDirectory())
    .map((x) => x.name)
    .sort();
const signed = new Set(["apt", "rpm", "apk"]);
const same = (a, b) => a?.toLowerCase() === b?.toLowerCase();
const stateFiles = async (root) =>
  Object.fromEntries(
    await Promise.all(
      (await dirs(root)).map(async (p) => [
        p,
        sha256(await readFile(join(root, p, "state.json"))),
      ]),
    ),
  );
export async function assertPending(root, request) {
  const prior = await json(join(root, ".pending.json"));
  if (prior && JSON.stringify(prior) !== JSON.stringify(request))
    throw new Error(
      "another Pages deployment is pending; retry its exact release",
    );
  return Boolean(prior);
}
export async function enrollSource(root, catalog, channel, legacyDir) {
  const pkg = catalog.channels[channel].package,
    path = join(root, pkg, "state.json"),
    current = await json(path);
  if (!current) return false;
  if (current.source_repo) {
    if (!same(current.source_repo, catalog.repo))
      throw new Error("receiver package belongs to another source");
    return false;
  }
  const legacy = await Promise.all(
    (await readdir(legacyDir))
      .filter((p) => p.endsWith(".json"))
      .map((p) => json(join(legacyDir, p))),
  );
  const sources = new Set(
    legacy
      .filter(
        (c) =>
          c?.channels?.[channel]?.package === pkg &&
          same(c.channels[channel].repo, catalog.channels[channel].repo),
      )
      .map((c) => c.repo.toLowerCase()),
  );
  if (sources.size !== 1 || !sources.has(catalog.repo.toLowerCase()))
    throw new Error("legacy source not uniquely enrolled; review source_repo");
  current.source_repo = catalog.repo;
  await writeFile(path, JSON.stringify(current, null, 2) + "\n");
  return true;
}
export async function verifyManifest(root, catalog, channel) {
  const pkg = catalog.channels[channel].package,
    state = await json(join(root, "state", pkg, "state.json"));
  if (!state) return;
  if (channel === "nix") {
    if (
      JSON.stringify(await json(join(root, "pkgs", pkg, "versions.json"))) !==
      JSON.stringify(state.systems)
    )
      throw new Error("Nix manifest missing or differs from state");
  } else {
    const live = await json(join(root, "bucket", pkg + ".json"));
    const expected = Object.fromEntries(
      Object.entries(state.architectures).map(([arch, v]) => [
        arch,
        {
          url: `https://github.com/${catalog.repo}/releases/download/v${v.version}/${v.asset}#/${pkg}.exe`,
          hash: v.sha256,
        },
      ]),
    );
    if (
      !live ||
      live.version !== state.version ||
      JSON.stringify(live.architecture) !== JSON.stringify(expected)
    )
      throw new Error("Scoop manifest missing or differs from state");
  }
}
export async function writePagesMarker(channel, out) {
  const files = {};
  if (channel === "apt")
    for (const p of [
      "dists/stable/InRelease",
      "dists/stable/Release",
      "dists/stable/Release.gpg",
      "key.gpg",
    ])
      files[p] = sha256(await readFile(join(out, p)));
  if (channel === "rpm")
    for (const p of ["RPM-GPG-KEY-vmvarela", "vmvarela.repo"])
      files[p] = sha256(await readFile(join(out, p)));
  if (channel === "rpm")
    for (const arch of await dirs(join(out, "packages")))
      for (const name of ["repomd.xml", "repomd.xml.asc"]) {
        const p = `packages/${arch}/repodata/${name}`;
        files[p] = sha256(await readFile(join(out, p)));
      }
  if (channel === "apk")
    files["vmvarela.rsa.pub"] = sha256(
      await readFile(join(out, "vmvarela.rsa.pub")),
    );
  if (channel === "apk")
    for (const arch of await dirs(out)) {
      const p = arch + "/APKINDEX.tar.gz",
        raw = await read(join(out, p));
      if (raw) files[p] = sha256(raw);
    }
  if (!Object.keys(files).length)
    throw new Error("no signed index metadata found");
  const data =
    JSON.stringify(
      { packages: await stateFiles(out + ".state"), files },
      null,
      2,
    ) + "\n";
  await writeFile(join(out, "distribution-state.json"), data);
  await writeFile(join(out + ".state", ".pages.json"), data);
}
export async function verifyPages(root, base, fetcher = fetch) {
  const prior = await read(join(root, ".pages.json")),
    packages = await stateFiles(root);
  if (!prior) {
    if (Object.keys(packages).length)
      throw new Error(
        "existing Pages state requires one-time reviewed reconciliation",
      );
    return;
  }
  const expected = JSON.parse(prior);
  if (JSON.stringify(expected.packages) !== JSON.stringify(packages))
    throw new Error("Pages state changed without confirmed deployment");
  for (const [path, digest] of Object.entries({
    "distribution-state.json": sha256(prior),
    ...expected.files,
  })) {
    if (
      !/^[A-Za-z0-9._/-]+$/.test(path) ||
      path.includes("..") ||
      !/^[a-f0-9]{64}$/.test(digest)
    )
      throw new Error("invalid Pages receipt");
    const result = await fetcher(base + "/" + path, { cache: "no-store" });
    if (
      !result.ok ||
      sha256(Buffer.from(await result.arrayBuffer())) !== digest
    )
      throw new Error("live Pages index differs from recorded state: " + path);
  }
}
async function main() {
  const [mode, channel, root, repo, requestFile, catalogFile, legacyDir] =
    process.argv.slice(2);
  if (mode === "marker") {
    await writePagesMarker(channel, root);
    return;
  }
  if (mode === "verify-pages") {
    await verifyPages(root, repo);
    return;
  }
  if (mode !== "guard") throw new Error("invalid receiver state mode");
  const request = JSON.parse(await readFile(requestFile, "utf8")),
    catalog = JSON.parse(await readFile(catalogFile, "utf8"));
  const resume = await assertPending(join(root, "state"), request);
  if (signed.has(channel) && !resume) {
    const [owner, name] = repo.toLowerCase().split("/");
    await verifyPages(
      join(root, "state"),
      `https://${owner}.github.io/${name}`,
    );
  }
  if (!signed.has(channel)) await verifyManifest(root, catalog, channel);
  const enrolled = await enrollSource(
    join(root, "state"),
    catalog,
    channel,
    legacyDir,
  );
  console.log(resume || enrolled ? "true" : "false");
}
if (import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
