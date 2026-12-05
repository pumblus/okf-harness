import {
  mkdir,
  mkdtemp as rawMkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  adapterProfiles,
  agentAdapters,
  bootstrapAgentProfiles,
  bootstrapAgents,
  bootstrapReferenceTemplatePaths,
  collectShadowingGlobalInstalls,
  installAgentAdapters,
  isShadowingOkfhExecutable,
  packageInfo,
  parseGlobalPackageVersion,
  referenceTemplatePaths,
  renderAgentAdapter,
  renderBootstrapAgent,
  renderPortableAgent,
  shadowingGlobalInstallCleanupCommand,
  skillName,
  supportedNativeIntegrationProfiles,
} from "../src/index.js";

const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
const tplRoot = fileURLToPath(new URL("../templates/okf-harness/", import.meta.url));

async function mkdtemp(): Promise<string> {
  const root = await rawMkdtemp(path.join(tmpdir(), "okfh-agent-pack-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  return root;
}

const fileOf = (files: Array<{ path: string; contents: string }>, p: string): string => {
  const hit = files.find((f) => f.path === p);
  if (!hit) throw new Error(`Missing rendered file: ${p}`);
  return hit.contents;
};

describe("@okf-harness/agent-pack", () => {
  it("exposes metadata, catalog, and shadowing-install contracts", () => {
    expect(packageInfo).toEqual({ name: "@okf-harness/agent-pack", role: "agent-pack" });
    expect(agentAdapters).toEqual(["claude", "codex"]);
    expect(bootstrapAgents).toEqual(["codex", "claude"]);
    expect(supportedNativeIntegrationProfiles.map((p) => p.id)).toEqual([
      "claude",
      "codex",
      "opencode",
      "pi",
      "hermes",
      "openclaw",
    ]);
    expect(
      supportedNativeIntegrationProfiles.find((p) => p.id === "openclaw")?.defaultSelected,
    ).toBe(false);
    expect(shadowingGlobalInstallCleanupCommand).toEqual({
      command: "npm",
      args: ["uninstall", "-g", "@okf-harness/cli", "@pumblus/okf-harness"],
    });
    expect(isShadowingOkfhExecutable("/usr/local/bin/okfh")).toBe(true);
    expect(isShadowingOkfhExecutable("/workspace/node_modules/.bin/okfh")).toBe(false);
    expect(isShadowingOkfhExecutable("C:\\workspace\\node_modules\\.bin\\okfh.cmd")).toBe(false);
    expect(
      collectShadowingGlobalInstalls({
        executablePath: "/usr/local/bin/okfh",
        bootstrapVersion: "0.5.4",
      }).map((i) => i.id),
    ).toEqual(["runtime", "bootstrap"]);
    expect(
      parseGlobalPackageVersion(
        JSON.stringify({ dependencies: { "@pumblus/okf-harness": { version: "0.5.4" } } }),
        "@pumblus/okf-harness",
      ),
    ).toBe("0.5.4");
  });

  it("renders workspace adapters matching templates and workflow contracts", async () => {
    const { version } = JSON.parse(await readFile(pkgPath, "utf8")) as { version: string };
    const claude = renderAgentAdapter({ adapter: "claude" });
    const codex = renderAgentAdapter({ adapter: "codex" });

    for (const [adapter, rendered] of [
      ["claude", claude],
      ["codex", codex],
    ] as const) {
      const prof = adapterProfiles[adapter];
      expect(rendered).toMatchObject({
        adapter,
        rootGuidancePath: prof.rootGuidancePath,
        skillRoot: prof.skillRoot,
        managedBlockStart: "<!-- OKF Harness: start -->",
        managedBlockEnd: "<!-- OKF Harness: end -->",
      });
      const rootTxt = fileOf(rendered.files, prof.rootGuidancePath);
      expect(rootTxt).toContain("<!-- OKF Harness: start -->");
      expect(rootTxt).toContain(`${prof.routePrefix}${skillName}`);
      expect(rootTxt).toContain("okfh doctor --json");
      expect(rootTxt).not.toContain(`${prof.routePrefix}okf-harness-init`);

      const skillPath = `${prof.skillRoot}/${skillName}/SKILL.md`;
      const skill = fileOf(rendered.files, skillPath);
      expect(skill).toContain(`name: ${skillName}`);
      expect(skill).toContain(`okf-harness-version: "${version}"`);
      expect(skill).toContain('okf-harness-managed: "true"');
      expect(skill).toContain('okf-harness-entrypoint: "workspace"');
      expect(skill).toContain(await readFile(path.join(tplRoot, "SKILL.md"), "utf8"));
      expect(skill).toContain("## First Useful Loop");
      expect(skill).not.toMatch(/allowed-tools|disable-model-invocation|on macOS/);

      for (const tp of referenceTemplatePaths) {
        const refPath = `${prof.skillRoot}/${skillName}/references/${tp}`;
        const refTxt = fileOf(rendered.files, refPath);
        expect(refTxt).toBe(await readFile(path.join(tplRoot, "references", tp), "utf8"));
        for (const h of [
          "## Intent",
          "## Preconditions",
          "## Allowed Commands",
          "## Allowed Writes",
          "## Completion Condition",
        ]) {
          expect(refTxt).toContain(h);
        }
      }
    }

    const answer = fileOf(codex.files, ".agents/skills/okf-harness/references/answer.md");
    const reconcile = fileOf(codex.files, ".agents/skills/okf-harness/references/reconcile.md");
    const ingest = fileOf(codex.files, ".agents/skills/okf-harness/references/ingest.md");
    expect(answer).toContain('okfh evidence "<question>" --workspace <workspace> --json');
    expect(answer).toContain("Do not run or hallucinate an `okfh query` command.");
    expect(answer).toContain("write-back permission");
    expect(reconcile).toContain("okfh source reconcile <prior-source-id> <revision-source-id>");
    expect(ingest).toContain("If registration or planning fails, stop before wiki edits");
    const stopPred =
      "An Agent stop is permitted only when the information needed to decide safely exists solely in the user's head.";
    expect(
      codex.files
        .map((f) => f.contents)
        .join("\n")
        .split(stopPred),
    ).toHaveLength(2);
  });

  it("renders unified host skills and portable distribution accurately", async () => {
    const { version } = JSON.parse(await readFile(pkgPath, "utf8")) as { version: string };
    const expectedPaths = [
      "skills/okf-harness/SKILL.md",
      ...bootstrapReferenceTemplatePaths.map((tp) => `skills/okf-harness/references/${tp}`),
    ];

    for (const agent of bootstrapAgents) {
      const prof = bootstrapAgentProfiles[agent];
      const other = agent === "codex" ? "claude" : "codex";
      const rendered = renderBootstrapAgent({ agent });
      expect(rendered.files.map((f) => f.path)).toEqual(expectedPaths);
      const skill = fileOf(rendered.files, "skills/okf-harness/SKILL.md");
      expect(skill).toContain(`okf-harness-version: "${version}"`);
      expect(skill).toContain('okf-harness-entrypoint: "host"');
      expect(skill).toContain(`okf-harness-agent: "${agent}"`);
      expect(skill).toContain("## Setup-Plus-Source");
      expect(skill).toContain("npx @okf-harness/setup@latest launch");
      expect(skill).not.toMatch(/npm install -g @okf-harness\/cli|okf-harness-bootstrap/);

      const setup = fileOf(rendered.files, "skills/okf-harness/references/setup.md");
      const repair = fileOf(rendered.files, "skills/okf-harness/references/repair.md");
      expect(setup).toContain(`${prof.routePrefix}${skillName}`);
      expect(setup).toContain(`--agents ${agent}`);
      expect(setup).toContain(`@okf-harness/cli@${version} okfh init`);
      expect(setup).not.toContain(`--agents ${other}`);
      expect(setup).not.toMatch(/\b(?:git|commit|hash|branch)\b/i);
      expect(repair).toContain(
        `npx @okf-harness/setup@latest launch --workspace <workspace> -- agent install ${agent} --json`,
      );
      expect(repair).not.toContain(`agent install ${other}`);
    }

    const portable = renderPortableAgent();
    expect(portable.distribution).toBe("portable");
    expect(portable.files.map((f) => f.path)).toEqual(expectedPaths);
    const pSkill = fileOf(portable.files, "skills/okf-harness/SKILL.md");
    expect(pSkill).toContain('okf-harness-distribution: "portable"');
    expect(pSkill).not.toContain("okf-harness-agent");
  });

  it("manages workspace adapter installation, legacy backups, conflicts, and dry-run", async () => {
    // 1. Preserves user guidance & backs up managed/custom/malformed legacy workflow skills
    const ws1 = await mkdtemp();
    await writeFile(path.join(ws1, "AGENTS.md"), "# User Rule\nKeep me.\n", "utf8");
    const initLegacy = path.join(ws1, ".agents/skills/okf-harness-init");
    const queryLegacy = path.join(ws1, ".agents/skills/okf-harness-query");
    const maintLegacy = path.join(ws1, ".agents/skills/okf-harness-maintain");
    await Promise.all(
      [initLegacy, queryLegacy, maintLegacy].map((d) => mkdir(d, { recursive: true })),
    );
    await writeFile(
      path.join(initLegacy, "SKILL.md"),
      '---\nname: okf-harness-init\nmetadata:\n  okf-harness-managed: "true"\n---\n',
    );
    await writeFile(path.join(initLegacy, "extra.md"), "keep\n");
    await writeFile(path.join(queryLegacy, "SKILL.md"), "---\nname: okf-harness-query\n---\n");
    await writeFile(path.join(queryLegacy, "notes.md"), "custom\n");
    await writeFile(path.join(maintLegacy, "notes.md"), "malformed\n");

    const r1 = await installAgentAdapters({ workspaceRoot: ws1, adapter: "codex" });
    expect(r1.conflicts).toEqual([]);
    expect(r1.managedBlocks).toEqual([{ path: "AGENTS.md", action: "inserted" }]);
    expect(r1.removedFiles).toEqual(
      expect.arrayContaining([
        ".agents/skills/okf-harness-init/SKILL.md",
        ".agents/skills/okf-harness-query/SKILL.md",
        ".agents/skills/okf-harness-maintain",
      ]),
    );
    expect(await readFile(path.join(ws1, "AGENTS.md"), "utf8")).toContain("Keep me.");
    const backupEntries = await readdir(path.join(ws1, ".okfh/backups/agent-skills"), {
      recursive: true,
      withFileTypes: true,
    });
    const backupPaths = backupEntries
      .filter((e) => e.isFile())
      .map((e) => path.join(e.parentPath, e.name).split(path.sep).join("/"));
    for (const sfx of [
      "okf-harness-init/extra.md",
      "okf-harness-query/notes.md",
      "okf-harness-maintain/notes.md",
    ]) {
      expect(backupPaths.some((p) => p.endsWith(sfx))).toBe(true);
    }

    // 2. Repairs unquoted managed skill references without --force
    const ws2 = await mkdtemp();
    const sRoot = path.join(ws2, ".agents/skills/okf-harness");
    await mkdir(path.join(sRoot, "references"), { recursive: true });
    await writeFile(
      path.join(sRoot, "SKILL.md"),
      "---\nname: okf-harness\nmetadata:\n  okf-harness-managed: true\n---\n",
    );
    await writeFile(path.join(sRoot, "references/answer.md"), "# Old\n");
    const r2 = await installAgentAdapters({ workspaceRoot: ws2, adapter: "codex" });
    expect(r2.conflicts).toEqual([]);
    expect(r2.replacedFiles).toContain(".agents/skills/okf-harness/references/answer.md");

    // 3. Protects non-managed skill & leaves legacy skills untouched on conflict
    const ws3 = await mkdtemp();
    await mkdir(path.join(ws3, ".agents/skills/okf-harness"), { recursive: true });
    await mkdir(path.join(ws3, ".agents/skills/okf-harness-query"), { recursive: true });
    await writeFile(path.join(ws3, ".agents/skills/okf-harness/SKILL.md"), "# Custom\n");
    await writeFile(path.join(ws3, ".agents/skills/okf-harness-query/SKILL.md"), "# Old\n");
    const r3 = await installAgentAdapters({ workspaceRoot: ws3, adapter: "codex" });
    expect(r3.conflicts).toEqual([
      expect.objectContaining({ path: ".agents/skills/okf-harness/SKILL.md" }),
    ]);
    await expect(stat(path.join(ws3, ".agents/skills/okf-harness-query"))).resolves.toBeDefined();

    // 4. Rejects malformed managed block & supports dry-run without writing
    const ws4 = await mkdtemp();
    await writeFile(path.join(ws4, "AGENTS.md"), "<!-- OKF Harness: start -->\n");
    expect(
      (await installAgentAdapters({ workspaceRoot: ws4, adapter: "codex" })).conflicts,
    ).toEqual([expect.objectContaining({ path: "AGENTS.md" })]);

    const ws5 = await mkdtemp();
    const r5 = await installAgentAdapters({ workspaceRoot: ws5, adapter: "claude", dryRun: true });
    expect(r5).toMatchObject({ dryRun: true, writtenFiles: [], conflicts: [] });
    expect(r5.plannedFiles).toContain("CLAUDE.md");
    await expect(stat(path.join(ws5, "CLAUDE.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
