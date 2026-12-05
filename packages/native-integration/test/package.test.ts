import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

  it("syncs managed OpenCode host skill, retires managed legacy skill, and preserves user skills", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "okfh-opencode-"));
    try {
      const cfgDir = path.join(tempRoot, "opencode");
      process.env.OPENCODE_CONFIG_DIR = cfgDir;
      const legacySkill = path.join(cfgDir, "skills/okf-harness-bootstrap/SKILL.md");
      const legacyNote = path.join(path.dirname(legacySkill), "notes.md");
      await mkdir(path.dirname(legacySkill), { recursive: true });
      await writeFile(
        legacySkill,
        '---\nname: okf-harness-bootstrap\nmetadata:\n  okf-harness-managed: "true"\n---\n',
      );
      await writeFile(legacyNote, "keep me\n");

      expect(await plugin()).toEqual({});
      expect(await readFile(path.join(cfgDir, "skills/okf-harness/SKILL.md"), "utf8")).toContain(
        "npx @okf-harness/setup@latest launch",
      );
      await expect(stat(legacySkill)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(legacyNote, "utf8")).resolves.toBe("keep me\n");

      const customCfg = path.join(tempRoot, "opencode-custom");
      process.env.OPENCODE_CONFIG_DIR = customCfg;
      const customLegacy = path.join(customCfg, "skills/okf-harness-bootstrap/SKILL.md");
      const customMain = path.join(customCfg, "skills/okf-harness/SKILL.md");
      await mkdir(path.dirname(customLegacy), { recursive: true });
      await mkdir(path.dirname(customMain), { recursive: true });
      await writeFile(
        customLegacy,
        '---\nname: custom\n---\n\nExample: okf-harness-managed: "true"\n',
      );
      await writeFile(customMain, "---\nname: okf-harness\n---\n\ncustom\n");
      await plugin();
      await expect(readFile(customLegacy, "utf8")).resolves.toContain("name: custom");
      await expect(readFile(customMain, "utf8")).resolves.toContain("custom");
    } finally {
      await rm(tempRoot, { force: true, recursive: true });
    }
  });
});
