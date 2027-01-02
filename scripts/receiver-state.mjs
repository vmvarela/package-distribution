import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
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
    (
      await readdir(legacyDir).catch((e) => {
        if (e.code === "ENOENT") return [];
        throw e;
      })
    )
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
// One-time migration checks the complete live package inventory (including
// unrequested packages) against durable state. APT additionally binds hashes;
// RPM/APK index package versions are checked before rebuilding signed indexes.
export async function verifyLegacyIndex(channel, root, base, fetcher = fetch) {
  const arches =
    channel === "apt"
      ? ["amd64", "arm64", "armhf", "i386"]
      : ["x86_64", "aarch64"];
  const expected = new Map(arches.map((a) => [a, []]));
  for (const pkg of await dirs(root)) {
    const state = await json(join(root, pkg, "state.json"));
    for (const [arch, items] of Object.entries(state.architectures)) {
      if (!expected.has(arch) || !Array.isArray(items) || !items.length)
        throw new Error("invalid legacy package state");
      for (const entry of channel === "apt" ? items.slice(0, 1) : items)
        expected
          .get(arch)
          .push(
            [pkg, entry.version, channel === "apt" ? entry.sha256 : ""].join(
              " ",
            ),
          );
    }
  }
  async function get(path, optional = false) {
    const response = await fetcher(base + "/" + path, { cache: "no-store" });
    if (optional && response.status === 404) return null;
    if (!response.ok) throw new Error("legacy index lookup failed: " + path);
    return Buffer.from(await response.arrayBuffer());
  }
  for (const arch of arches) {
    let actual = [];
    if (channel === "apt") {
      const data = await get(`dists/stable/main/binary-${arch}/Packages`, true);
      if (data)
        for (const stanza of data
          .toString("utf8")
          .trim()
          .split(/\n\n+/)
          .filter(Boolean)) {
          const fields = Object.fromEntries(
            stanza
              .split("\n")
              .filter((l) => /^[A-Za-z0-9-]+: /.test(l))
              .map((l) => [
                l.slice(0, l.indexOf(": ")),
                l.slice(l.indexOf(": ") + 2),
              ]),
          );
          if (!fields.Package || !fields.Version || !fields.SHA256)
            throw new Error("invalid APT package entry");
          actual.push(
            [fields.Package, fields.Version, fields.SHA256].join(" "),
          );
        }
    } else if (channel === "rpm") {
      const xml = await get(`packages/${arch}/repodata/repomd.xml`, true);
      if (xml) {
        const path = xml
          .toString("utf8")
          .match(
            /<data type="primary">[\s\S]*?<location href="(repodata\/[-A-Za-z0-9._]+\.gz)"/,
          )?.[1];
        if (!path) throw new Error("RPM primary metadata not found");
        const primary = gunzipSync(
          await get(`packages/${arch}/${path}`),
        ).toString("utf8");
        for (const entry of primary.matchAll(
          /<package\b[^>]*>([\s\S]*?)<\/package>/g,
        )) {
          const name = entry[1].match(/<name>([^<]+)<\/name>/)?.[1],
            version = entry[1].match(/<version\b[^>]*\bver="([^"]+)"/)?.[1];
          if (!name || !version) throw new Error("invalid RPM package entry");
          actual.push([name, version, ""].join(" "));
        }
      }
    } else if (channel === "apk") {
      const data = await get(`${arch}/APKINDEX.tar.gz`, true);
      if (data) {
        const result = spawnSync(
          "tar",
          ["--ignore-zeros", "-xOzf", "-", "APKINDEX"],
          { input: data, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
        );
        if (result.status !== 0) throw new Error("invalid APK index archive");
        for (const stanza of result.stdout
          .trim()
          .split(/\n\n+/)
          .filter(Boolean)) {
          const name = stanza.match(/^P:(.+)$/m)?.[1],
            version = stanza.match(/^V:(.+)$/m)?.[1];
          if (!name || !version) throw new Error("invalid APK package entry");
          actual.push([name, version, ""].join(" "));
        }
      }
    }
    if (
      JSON.stringify(actual.sort()) !==
      JSON.stringify(expected.get(arch).sort())
    )
      throw new Error("legacy live index differs from durable state: " + arch);
  }
}
export async function verifyPages(root, base, fetcher = fetch) {
  const prior = await read(join(root, ".pages.json")),
    packages = await stateFiles(root);
  if (!prior) {
    if (Object.keys(packages).length) {
      const enrollment = await json(join(root, ".pages-enroll.json"));
      if (JSON.stringify(enrollment?.packages) !== JSON.stringify(packages))
        throw new Error(
          "existing Pages state requires one-time reviewed reconciliation",
        );
      return true;
    }
    const response = await fetcher(base + "/", { cache: "no-store" });
    if (response.status !== 404 && response.status !== 410)
      throw new Error(
        "empty receiver state but Pages may already exist; review before bootstrap",
      );
    return false;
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
  if (mode === "prepare-enrollment") {
    await verifyLegacyIndex(channel, root, repo);
    console.log(JSON.stringify({ packages: await stateFiles(root) }, null, 2));
    return;
  }
  if (mode === "verify-pages") {
    if (await verifyPages(root, repo))
      throw new Error("deployment receipt not established");
    return;
  }
  if (mode !== "guard") throw new Error("invalid receiver state mode");
  const request = JSON.parse(await readFile(requestFile, "utf8")),
    catalog = JSON.parse(await readFile(catalogFile, "utf8"));
  const resume = await assertPending(join(root, "state"), request);
  let pagesEnrollment = false;
  if (signed.has(channel) && !resume) {
    const [owner, name] = repo.toLowerCase().split("/");
    pagesEnrollment = await verifyPages(
      join(root, "state"),
      `https://${owner}.github.io/${name}`,
    );
    if (pagesEnrollment)
      await verifyLegacyIndex(
        channel,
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
  console.log(resume || enrolled || pagesEnrollment ? "true" : "false");
}
if (import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
