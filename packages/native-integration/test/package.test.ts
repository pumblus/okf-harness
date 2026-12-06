import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../src/opencode.js";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(packageRoot, "../..");
const prevConfigDir = process.env.OPENCODE_CONFIG_DIR;

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
  else process.env.OPENCODE_CONFIG_DIR = prevConfigDir;
});

describe("@pumblus/okf-harness package", () => {
  it("publishes native integration surfaces and unified host skills across OpenCode, Pi, OpenClaw, and Hermes", async () => {
    const pkg = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));
    expect(pkg).toMatchObject({
      name: "@pumblus/okf-harness",
      main: "./dist/opencode.js",
      exports: { ".": { types: "./dist/opencode.d.ts", import: "./dist/opencode.js" } },
      files: ["dist", "skills", "README.md"],
      pi: { skills: ["./skills"] },
    });
    expect(pkg.keywords).toEqual(expect.arrayContaining(["openclaw", "clawhub"]));
    expect(pkg.bin).toBeUndefined();
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.scripts.postinstall).toBeUndefined();

    const packaged = await readFile(path.join(packageRoot, "skills/okf-harness/SKILL.md"), "utf8");
    const hermes = await readFile(path.join(repoRoot, "skills/okf-harness/SKILL.md"), "utf8");
    for (const s of [packaged, hermes]) {
      expect(s).toContain("name: okf-harness");
      expect(s).toContain('okf-harness-entrypoint: "host"');
      expect(s).toContain("npx @okf-harness/setup@latest launch");
      expect(s).toContain(`@okf-harness/cli@${pkg.version} okfh init`);
      expect(s).not.toContain("@okf-harness/cli@latest okfh init");
      expect(s).not.toContain("name: okf-harness-bootstrap");
      expect(s).not.toContain("npm install -g @okf-harness/cli");
    }
    expect(packaged).toContain("compatibility: pi, opencode, openclaw");
    expect(hermes).toContain('okf-harness-install-id: "pumblus/okf-harness/okf-harness"');
    expect(hermes.slice(hermes.indexOf("\n---\n") + 5)).toBe(
      packaged.slice(packaged.indexOf("\n---\n") + 5),
    );
  });

  it("[b620d0d] preserves arbitrary user files during legacy cleanup and never overwrites unmanaged OpenCode skills", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "okfh-opencode-"));
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.stringMatching(/^[a-z][a-z0-9_-]{1,10}\.md$/), {
            minLength: 1,
            maxLength: 3,
          }),
          fc.string({ minLength: 1, maxLength: 60 }),
          fc.string({ minLength: 1, maxLength: 60 }),
          fc.boolean(),
          async (rawNames, noteBody, customBody, spoofBodyMarker) => {
            const userNames = [...new Set(rawNames)];
            const cfgDir = await mkdtemp(path.join(tempRoot, "managed-"));
            process.env.OPENCODE_CONFIG_DIR = cfgDir;
            const legacyDir = path.join(cfgDir, "skills/okf-harness-bootstrap");
            const legacySkill = path.join(legacyDir, "SKILL.md");
            await mkdir(legacyDir, { recursive: true });
            await writeFile(
              legacySkill,
              '---\nname: okf-harness-bootstrap\nmetadata:\n  okf-harness-managed: "true"\n---\n',
            );
            for (const name of userNames) {
              await writeFile(path.join(legacyDir, name), `${name}:${noteBody}`);
            }

            expect(await plugin()).toEqual({});
            expect(
              await readFile(path.join(cfgDir, "skills/okf-harness/SKILL.md"), "utf8"),
            ).toContain("npx @okf-harness/setup@latest launch");
            await expect(stat(legacySkill)).rejects.toMatchObject({ code: "ENOENT" });
            for (const name of userNames) {
              expect(await readFile(path.join(legacyDir, name), "utf8")).toBe(
                `${name}:${noteBody}`,
              );
            }

            // Unmanaged user skills (even with body text spoofing the marker) must remain untouched
            const customCfg = await mkdtemp(path.join(tempRoot, "custom-"));
            process.env.OPENCODE_CONFIG_DIR = customCfg;
            const customLegacy = path.join(customCfg, "skills/okf-harness-bootstrap/SKILL.md");
            const customMain = path.join(customCfg, "skills/okf-harness/SKILL.md");
            await mkdir(path.dirname(customLegacy), { recursive: true });
            await mkdir(path.dirname(customMain), { recursive: true });
            const legacyContent = spoofBodyMarker
              ? `---\nname: custom\n---\n\n  okf-harness-managed: "true"\n${customBody}\n`
              : `---\nname: custom\n---\n\n${customBody}\n`;
            const mainContent = spoofBodyMarker
              ? `---\nname: okf-harness\n---\n\n  okf-harness-managed: "true"\n${customBody}\n`
              : `---\nname: okf-harness\n---\n\n${customBody}\n`;
            await writeFile(customLegacy, legacyContent);
            await writeFile(customMain, mainContent);

            await plugin();
            expect(await readFile(customLegacy, "utf8")).toBe(legacyContent);
            expect(await readFile(customMain, "utf8")).toBe(mainContent);
          },
        ),
        { numRuns: 15 },
      );
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });
});
