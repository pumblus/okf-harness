import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const coreRoot = path.resolve(testDir, "..");
const coreSrcDir = path.join(coreRoot, "src");

const FORBIDDEN_PACKAGE_PREFIXES = ["@okf-harness/", "@pumblus/"];
const IMPORT_SPECIFIER_RE = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

describe("@okf-harness/core layering invariants", () => {
  it("declares no sibling workspace packages in package.json", async () => {
    const raw = await readFile(path.join(coreRoot, "package.json"), "utf8");
    const manifest = JSON.parse(raw) as Record<string, Record<string, string> | undefined>;
    const depFields = [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ] as const;

    const violations: string[] = [];
    for (const field of depFields) {
      for (const depName of Object.keys(manifest[field] ?? {})) {
        if (FORBIDDEN_PACKAGE_PREFIXES.some((prefix) => depName.startsWith(prefix))) {
          violations.push(`${field}: ${depName}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("imports no sibling workspace packages in src/**/*.ts", async () => {
    const tsFiles = await collectTsFiles(coreSrcDir);
    expect(tsFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const filePath of tsFiles) {
      const content = await readFile(filePath, "utf8");
      const relFile = path.relative(coreRoot, filePath);
      for (const match of content.matchAll(IMPORT_SPECIFIER_RE)) {
        const specifier = match[1];
        if (!specifier) {
          continue;
        }
        if (FORBIDDEN_PACKAGE_PREFIXES.some((prefix) => specifier.startsWith(prefix))) {
          violations.push(`${relFile}: ${specifier}`);
          continue;
        }
        if (specifier.startsWith(".")) {
          const resolved = path.resolve(path.dirname(filePath), specifier);
          const relToCore = path.relative(coreRoot, resolved);
          if (relToCore.startsWith("..") || path.isAbsolute(relToCore)) {
            violations.push(`${relFile}: escapes packages/core via ${specifier}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
