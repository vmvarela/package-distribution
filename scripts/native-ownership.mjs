import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const entries = async (p) =>
  readdir(p, { withFileTypes: true }).catch((e) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
const identity = (channel, name) =>
  channel === "pypi"
    ? name.toLowerCase().replace(/[-_.]+/g, "-")
    : name.toLowerCase();
export async function priorReceipt(plan, root) {
  const { catalog, channel, version, track, checksumSHA256, catalogSHA256 } =
    plan;
  const name =
    channel === "oci"
      ? catalog.channels.oci.repo.toLowerCase()
      : catalog.channels[channel].package;
  let prior = null;
  for (const project of (await entries(root)).filter((e) => e.isDirectory())) {
    for (const entry of (await entries(join(root, project.name))).filter(
      (e) => e.isFile() && e.name.endsWith(".json"),
    )) {
      const receipt = JSON.parse(
        await readFile(join(root, project.name, entry.name), "utf8"),
      );
      if (
        receipt.channel !== channel ||
        identity(channel, receipt.registry) !== identity(channel, name)
      )
        continue;
      if (
        receipt.schema_version !== 1 ||
        receipt.project !== catalog.project ||
        receipt.source.toLowerCase() !== catalog.repo.toLowerCase()
      )
        throw new Error("registry identity belongs to another source");
      if (receipt.version === version) {
        if (
          receipt.track !== track ||
          receipt.checksums_sha256 !== checksumSHA256 ||
          receipt.catalog_sha256 !== catalogSHA256
        )
          throw new Error("recorded release binding differs");
        prior = receipt;
      }
    }
  }
  return prior;
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [handoff, root] = process.argv.slice(2),
    plan = JSON.parse(await readFile(join(handoff, "plan.json"), "utf8"));
  const receipt = await priorReceipt(
    plan,
    join(root, "state/native", plan.channel),
  );
  if (receipt)
    await writeFile(
      join(handoff, "prior-receipt.json"),
      JSON.stringify(receipt) + "\n",
    );
}
