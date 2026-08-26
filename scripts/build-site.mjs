#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const siteSourceDir = path.join(repoRoot, "site", "src");
const siteOutputDir = path.join(repoRoot, "site", "dist");

// The public homepage route contract (ADR-0046, ADR-0047). This list is the only
// source of `_redirects`, so a route outside the contract cannot be added by
// editing a separate file.
const redirects = [
  ["/install.sh", "https://github.com/pumblus/okf-harness/releases/latest/download/install.sh"],
  ["/install.ps1", "https://github.com/pumblus/okf-harness/releases/latest/download/install.ps1"],
  ["/docs", "https://github.com/pumblus/okf-harness/tree/main/docs"],
  ["/docs/*", "https://github.com/pumblus/okf-harness/blob/main/docs/:splat"],
  ["/llms.txt", "https://raw.githubusercontent.com/pumblus/okf-harness/main/llms.txt"],
  ["/llms-full.txt", "https://raw.githubusercontent.com/pumblus/okf-harness/main/llms-full.txt"],
];

const { version } = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
const template = await readFile(path.join(siteSourceDir, "index.html"), "utf8");
const html = template.replaceAll("{{PACKAGE_VERSION}}", version);

const unresolved = html.match(/{{[^{}]+}}/g);
if (unresolved) {
  console.error(`site HTML has unresolved placeholders: ${unresolved.join(", ")}`);
  process.exit(1);
}

await mkdir(siteOutputDir, { recursive: true });
await writeFile(path.join(siteOutputDir, "index.html"), html);
await writeFile(
  path.join(siteOutputDir, "_redirects"),
  `${redirects.map(([source, destination]) => `${source} ${destination} 302`).join("\n")}\n`,
);
console.log(`wrote ${path.relative(repoRoot, siteOutputDir)}`);
