import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [channel, repo, out] = process.argv.slice(2);
if (!["apt", "rpm", "apk"].includes(channel) || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repo) || !out) throw new Error("invalid receiver index arguments");
const [owner, name] = repo.toLowerCase().split("/");
const url = `https://${owner}.github.io/${name}`;
const instructions = {
  apt: `curl -fsSL ${url}/key.gpg | sudo tee /etc/apt/keyrings/distribution.asc
echo "deb [signed-by=/etc/apt/keyrings/distribution.asc] ${url} stable main" | sudo tee /etc/apt/sources.list.d/distribution.list
sudo apt update
sudo apt install PACKAGE`,
  rpm: `sudo curl -fsSL ${url}/vmvarela.repo -o /etc/yum.repos.d/distribution.repo
sudo dnf install PACKAGE`,
  apk: `wget -qO /etc/apk/keys/vmvarela.rsa.pub ${url}/vmvarela.rsa.pub
echo "${url}" >> /etc/apk/repositories
apk update
apk add PACKAGE`,
};
const packages = (await readdir(`${out}.state`, { withFileTypes: true }))
  .filter(e => e.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(e.name)).map(e => e.name).sort();
await writeFile(join(out, "index.html"), `<!DOCTYPE html>
<html lang="en"><meta charset="utf-8"><title>${channel.toUpperCase()} packages</title>
<h1>${channel.toUpperCase()} packages</h1>
<p>Replace PACKAGE with one of: ${packages.join(", ")}.</p>
<pre>${instructions[channel]}</pre></html>
`);

