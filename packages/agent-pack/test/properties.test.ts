import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  agentAdapters,
  bootstrapAgents,
  computeDrift,
  fastDetectGlobalPackageVersion,
  installAgentAdapters,
  installBootstrapAgent,
  nativeIntegrationProfile,
  oldWorkflowSkillNames,
  readBootstrapAgentStatus,
  referenceTemplatePaths,
  renderAgentAdapter,
  renderBootstrapAgent,
  renderPortableAgent,
  shouldUseWindowsShell,
  supportedNativeIntegrationProfiles,
  uninstallBootstrapAgent,
  verifyNativeIntegration,
  windowsShellInvocation,
} from "../src/index.js";

async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "okfh-pack-prop-"));
  onTestFinished(() => rm(dir, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function makeColonFreeTempRoot(prefix: string): Promise<string> {
  const cacheDir = path.join(process.cwd(), "node_modules", ".cache");
  await mkdir(cacheDir, { recursive: true });
  const dir = await mkdtemp(path.join(cacheDir, prefix));
  onTestFinished(() => rm(dir, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

describe("@okf-harness/agent-pack formal invariants & historical bug properties", () => {
  it("[9dc0bb5, 268bf42] substitutes every template variable and pins exact runtime versions across all targets", () => {
    const semverArb = fc
      .tuple(fc.nat({ max: 20 }), fc.nat({ max: 30 }), fc.nat({ max: 50 }))
      .map(([a, b, c]) => `${a}.${b}.${c}`);

    fc.assert(
      fc.property(semverArb, (version) => {
        for (const adapter of agentAdapters) {
          const res = renderAgentAdapter({ adapter, version });
          for (const f of res.files) {
            expect(f.contents).not.toMatch(/\{\{[^}]+\}\}/);
          }
          const skill = res.files.find((f) => f.path.endsWith("/SKILL.md"));
          expect(skill?.contents).toContain(`okf-harness-version: "${version}"`);
        }
        for (const agent of bootstrapAgents) {
          const res = renderBootstrapAgent({ agent, version });
          for (const f of res.files) {
            expect(f.contents).not.toMatch(/\{\{[^}]+\}\}/);
            expect(f.contents).not.toContain("@okf-harness/cli@latest okfh init");
          }
          const setupRef = res.files.find((f) => f.path.endsWith("/setup.md"));
          expect(setupRef?.contents).toContain(`@okf-harness/cli@${version} okfh init`);
        }
        const portable = renderPortableAgent({ version });
        for (const f of portable.files) {
          expect(f.contents).not.toMatch(/\{\{[^}]+\}\}/);
        }
      }),
      { numRuns: 60 },
    );
  });

  it("[c123ca3] enforces anti-symmetry, transitivity, and strict numeric ordering on computeDrift", () => {
    const segArb = fc.array(fc.nat({ max: 50 }), { minLength: 1, maxLength: 4 });
    const cmpSegs = (a: number[], b: number[]): number => {
      for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
        const d = (a[i] ?? 0) - (b[i] ?? 0);
        if (d !== 0) return d;
      }
      return 0;
    };

    fc.assert(
      fc.property(segArb, segArb, segArb, (a, b, c) => {
        const va = a.join(".");
        const vb = b.join(".");
        const vc = c.join(".");
        const dab = computeDrift(va, vb);
        const dba = computeDrift(vb, va);
        const cmpAB = cmpSegs(a, b);
        expect(dab).toBe(cmpAB < 0 ? "older" : cmpAB > 0 ? "newer" : "unknown");
        expect(dba).toBe(cmpAB > 0 ? "older" : cmpAB < 0 ? "newer" : "unknown");
        expect(dab === "older").toBe(dba === "newer");
        expect(computeDrift(va, va)).toBe("unknown");
        if (dab === "older" && computeDrift(vb, vc) === "older") {
          expect(computeDrift(va, vc)).toBe("older");
        }
      }),
      { numRuns: 200 },
    );

    const malformedArb = fc.oneof(
      fc.constantFrom(undefined, "", "v1.0.0", "1.0.0-beta.1", "1..2", "1.a.2", "latest"),
      fc.stringMatching(/^[a-zA-Z_-][a-zA-Z0-9._-]{0,12}$/),
    );
    fc.assert(
      fc.property(malformedArb, segArb, (bad, valid) => {
        const v = valid.join(".");
        expect(computeDrift(bad, v)).toBe("unknown");
        expect(computeDrift(v, bad ?? "")).toBe("unknown");
      }),
      { numRuns: 100 },
    );
  });

  it("[b620d0d, c123ca3] preserves arbitrary user files in bootstrap lifecycle, refuses unmanaged skills, and handles status transitions without throwing", async () => {
    const root = await makeTempRoot();
    const envFor = (home: string): NodeJS.ProcessEnv => ({
      HOME: home,
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      CODEX_HOME: path.join(home, ".codex"),
      PATH: "",
    });

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...bootstrapAgents),
        fc.stringMatching(/^[a-z][a-z0-9_-]{1,10}\.md$/),
        fc.string({ minLength: 1, maxLength: 60 }),
        fc.string({ minLength: 1, maxLength: 60 }),
        fc.boolean(),
        async (agent, userFileName, legacyNote, customBody, includeFakeMarkerInBody) => {
          const home = await mkdtemp(path.join(root, "boot-"));
          const env = envFor(home);
          const targetDir = path.join(home, agent === "claude" ? ".claude" : ".agents");
          const skillDir = path.join(targetDir, "skills/okf-harness");
          const legacyDir = path.join(targetDir, "skills/okf-harness-bootstrap");

          // 1. Unmanaged host skill (including fake managed marker in body only) must be refused untouched
          await mkdir(skillDir, { recursive: true });
          const unmanagedText = includeFakeMarkerInBody
            ? `---\nname: okf-harness\n---\n\n${customBody}\n  okf-harness-managed: "true"\n`
            : `# User skill\n${customBody}\n`;
          await writeFile(path.join(skillDir, "SKILL.md"), unmanagedText, "utf8");
          await writeFile(path.join(skillDir, userFileName), legacyNote, "utf8");

          const stConflict = await readBootstrapAgentStatus({ agent, env });
          expect(stConflict.state).toBe("unmanaged-conflict");
          expect(stConflict.managed).toBe(false);

          const insConflict = await installBootstrapAgent({ agent, env });
          expect(insConflict.conflicts.length).toBeGreaterThan(0);
          expect(insConflict.writtenFiles).toEqual([]);
          expect(await readFile(path.join(skillDir, "SKILL.md"), "utf8")).toBe(unmanagedText);
          expect(await readFile(path.join(skillDir, userFileName), "utf8")).toBe(legacyNote);

          const unConflict = await uninstallBootstrapAgent({ agent, env });
          expect(unConflict.conflicts.length).toBeGreaterThan(0);
          expect(unConflict.removedFiles).toEqual([]);
          expect(await readFile(path.join(skillDir, "SKILL.md"), "utf8")).toBe(unmanagedText);

          // 2. Managed install cleans only managed legacy files while preserving user files in legacy & current dirs
          await rm(skillDir, { recursive: true, force: true });
          await mkdir(legacyDir, { recursive: true });
          await writeFile(
            path.join(legacyDir, "SKILL.md"),
            '---\nname: okf-harness-bootstrap\nmetadata:\n  okf-harness-managed: "true"\n---\n',
            "utf8",
          );
          await writeFile(path.join(legacyDir, userFileName), legacyNote, "utf8");

          const installed = await installBootstrapAgent({ agent, env });
          expect(installed.conflicts).toEqual([]);
          expect(installed.status.state).toBe("installed");
          expect(await readFile(path.join(legacyDir, userFileName), "utf8")).toBe(legacyNote);

          // Version drift detection matches computeDrift
          const driftVer = "0.0.1";
          const currentSkill = await readFile(path.join(skillDir, "SKILL.md"), "utf8");
          await writeFile(
            path.join(skillDir, "SKILL.md"),
            currentSkill.replace(
              /okf-harness-version: "[^"]+"/,
              `okf-harness-version: "${driftVer}"`,
            ),
            "utf8",
          );
          const drifted = await readBootstrapAgentStatus({ agent, env });
          expect(drifted.state).toBe("version-drifted");
          expect(drifted.versionDrift).toBe(computeDrift(driftVer, drifted.expectedVersion));

          // Extra user file inside managed skill dir survives uninstall
          await writeFile(path.join(skillDir, userFileName), customBody, "utf8");
          const uninstalled = await uninstallBootstrapAgent({ agent, env });
          expect(uninstalled.conflicts).toEqual([]);
          expect(await readFile(path.join(skillDir, userFileName), "utf8")).toBe(customBody);
        },
      ),
      { numRuns: 10 },
    );

    // c123ca3: blocked path (file instead of dir) and unwritable target never throw
    const blockedHome = await mkdtemp(path.join(root, "blocked-"));
    await mkdir(path.join(blockedHome, ".agents"), { recursive: true });
    await writeFile(path.join(blockedHome, ".agents/skills"), "not a directory\n", "utf8");
    const blockedStatus = await readBootstrapAgentStatus({
      agent: "codex",
      env: envFor(blockedHome),
    });
    expect(blockedStatus.state).toBe("unmanaged-conflict");

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const roHome = await mkdtemp(path.join(root, "ro-"));
      const roDir = path.join(roHome, ".agents");
      await mkdir(roDir, { recursive: true });
      await chmod(roDir, 0o500);
      try {
        const roStatus = await readBootstrapAgentStatus({ agent: "codex", env: envFor(roHome) });
        expect(roStatus.state).toBe("unwritable-target");
        const roInstall = await installBootstrapAgent({ agent: "codex", env: envFor(roHome) });
        expect(roInstall.status.state).toBe("unwritable-target");
        expect(roInstall.writtenFiles).toEqual([]);
      } finally {
        await chmod(roDir, 0o700);
      }
    }
  });

  it("[b620d0d, edccce8] preserves arbitrary user prose outside managed blocks, backs up legacy skills, and blocks symlink escapes across all adapter target paths", async () => {
    const root = await makeTempRoot();
    const outside = path.join(root, "outside");
    await mkdir(outside, { recursive: true });

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("claude" as const, "codex" as const),
        fc.stringMatching(/^[A-Za-z0-9 _.,:;!?#-]{1,60}$/),
        fc.stringMatching(/^[A-Za-z0-9 _.,:;!?#-]{1,60}$/),
        fc.constantFrom(...oldWorkflowSkillNames),
        fc.string({ minLength: 1, maxLength: 40 }),
        async (adapter, headerNote, footerNote, legacySkill, customBody) => {
          const ws = await mkdtemp(path.join(root, "ws-"));
          const rootFile = adapter === "claude" ? "CLAUDE.md" : "AGENTS.md";
          const skillRoot = adapter === "claude" ? ".claude/skills" : ".agents/skills";
          await writeFile(
            path.join(ws, rootFile),
            `# Custom Header\n${headerNote}\n\n# Footer\n${footerNote}\n`,
            "utf8",
          );
          const legacyDir = path.join(ws, skillRoot, legacySkill);
          await mkdir(legacyDir, { recursive: true });
          await writeFile(path.join(legacyDir, "user-note.md"), customBody, "utf8");

          const first = await installAgentAdapters({ workspaceRoot: ws, adapter });
          expect(first.conflicts).toEqual([]);
          expect(first.backupDirectories.length).toBe(1);

          const merged = await readFile(path.join(ws, rootFile), "utf8");
          expect(merged).toContain(headerNote);
          expect(merged).toContain(footerNote);
          expect(merged).toContain("<!-- OKF Harness: start -->");
          expect(merged).toContain("<!-- OKF Harness: end -->");

          const backupNote = await readFile(
            path.join(ws, first.backupDirectories[0] as string, "user-note.md"),
            "utf8",
          );
          expect(backupNote).toBe(customBody);

          // Idempotence on second run
          const second = await installAgentAdapters({ workspaceRoot: ws, adapter });
          expect(second.conflicts).toEqual([]);
          expect(second.managedBlocks).toEqual([{ path: rootFile, action: "unchanged" }]);
          expect(second.writtenFiles).toEqual([]);
          expect(second.replacedFiles).toEqual([]);
        },
      ),
      { numRuns: 12 },
    );

    // edccce8: fuzz symlink escapes across EVERY adapter target path (root guidance, skills dir, skill folder, SKILL.md, references dir, ref file, .okfh/backups)
    type EscapeSlot =
      | "root"
      | "skillsDir"
      | "skillDir"
      | "skillFile"
      | "refsDir"
      | "refFile"
      | "backups";
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("claude" as const, "codex" as const),
        fc.constantFrom<EscapeSlot>(
          "root",
          "skillsDir",
          "skillDir",
          "skillFile",
          "refsDir",
          "refFile",
          "backups",
        ),
        fc.constantFrom(...referenceTemplatePaths),
        async (adapter, slot, refFile) => {
          const symWs = await mkdtemp(path.join(root, "sym-ws-"));
          const outSub = await mkdtemp(path.join(outside, "sink-"));
          const rootFile = adapter === "claude" ? "CLAUDE.md" : "AGENTS.md";
          const skillRoot = adapter === "claude" ? ".claude/skills" : ".agents/skills";

          if (slot === "root") {
            await symlink(path.join(outSub, rootFile), path.join(symWs, rootFile));
          } else if (slot === "skillsDir") {
            await mkdir(path.join(symWs, path.dirname(skillRoot)), { recursive: true });
            await symlink(outSub, path.join(symWs, skillRoot));
          } else if (slot === "skillDir") {
            await mkdir(path.join(symWs, skillRoot), { recursive: true });
            await symlink(outSub, path.join(symWs, skillRoot, "okf-harness"));
          } else if (slot === "skillFile") {
            await mkdir(path.join(symWs, skillRoot, "okf-harness"), { recursive: true });
            await symlink(
              path.join(outSub, "SKILL.md"),
              path.join(symWs, skillRoot, "okf-harness/SKILL.md"),
            );
          } else if (slot === "refsDir") {
            await mkdir(path.join(symWs, skillRoot, "okf-harness"), { recursive: true });
            await symlink(outSub, path.join(symWs, skillRoot, "okf-harness/references"));
          } else if (slot === "refFile") {
            await mkdir(path.join(symWs, skillRoot, "okf-harness/references"), { recursive: true });
            await symlink(
              path.join(outSub, refFile),
              path.join(symWs, skillRoot, "okf-harness/references", refFile),
            );
          } else {
            // Seed a legacy skill so backup path `.okfh/backups/...` is actually exercised
            await mkdir(path.join(symWs, skillRoot, oldWorkflowSkillNames[0] as string), {
              recursive: true,
            });
            await mkdir(path.join(symWs, ".okfh"), { recursive: true });
            await symlink(outSub, path.join(symWs, ".okfh/backups"));
          }

          await expect(
            installAgentAdapters({ workspaceRoot: symWs, adapter }),
          ).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
          expect(await readdir(outSub)).toEqual([]);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("[5828815] restricts Windows shell execution to the 4-command allowlist and isolates .cmd/.bat shims", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("darwin", "linux", "win32"),
        fc.oneof(
          fc.constantFrom("git", "npm", "okfh", "pnpm", "GIT", "NPM"),
          fc.stringMatching(/^[a-z0-9_-]{1,12}$/),
        ),
        (plat, exe) => {
          const allowed = ["git", "npm", "okfh", "pnpm"].includes(exe.toLowerCase());
          expect(shouldUseWindowsShell(plat, exe)).toBe(plat === "win32" && allowed);
        },
      ),
      { numRuns: 150 },
    );

    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9_ -]{1,15}$/),
        fc.constantFrom(".cmd", ".CMD", ".bat", ".exe", ""),
        (dirName, ext) => {
          const exePath = `C:\\Program Files\\${dirName}\\tool${ext}`;
          const winInv = windowsShellInvocation("tool", exePath, "win32");
          if (ext.toLowerCase() === ".cmd" || ext.toLowerCase() === ".bat") {
            expect(winInv).toEqual({
              command: `tool${ext}`,
              cwd: `C:\\Program Files\\${dirName}`,
              shell: true,
            });
          } else {
            expect(winInv).toEqual({ command: exePath, shell: false });
          }
          expect(windowsShellInvocation("tool", exePath, "darwin")).toEqual({
            command: exePath,
            shell: false,
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("enforces fail-closed probe verification across all 6 native integration profiles", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...supportedNativeIntegrationProfiles.map((p) => p.id)),
        fc.oneof(
          fc.constant([]),
          fc.constant([{ stdout: "{}" }]),
          fc.integer({ min: 1, max: 127 }).map((code) => [{ stdout: "{}", exitCode: code }]),
          fc.string({ maxLength: 30 }).map((garbage) => [
            { stdout: garbage, exitCode: 0 },
            { stdout: garbage, exitCode: 0 },
          ]),
        ),
        (id, badProbes) => {
          const def = nativeIntegrationProfile(id).verification;
          const res = verifyNativeIntegration(def, badProbes);
          expect(res.outcome).not.toBe("verified");
        },
      ),
      { numRuns: 120 },
    );
  });

  it("matches @npmcli/config global prefix precedence across POSIX/Windows builtin npmrc, APPDATA, and env overrides", async () => {
    const root = await makeTempRoot();
    const posixRoot = await makeColonFreeTempRoot("okfh-pack-posix-");
    const pkg = "@pumblus/okf-harness";
    const verArb = fc
      .tuple(fc.nat({ max: 9 }), fc.nat({ max: 20 }), fc.nat({ max: 20 }))
      .map(([a, b, c]) => `${a}.${b}.${c}`);

    // 1. POSIX layout: respects builtin/etc/user npmrc prefix & globalconfig, PREFIX/DESTDIR/NPM_CONFIG_* overrides
    await fc.assert(
      fc.asyncProperty(
        fc.option(verArb, { nil: undefined }),
        fc.constantFrom(
          "none",
          "builtin-prefix",
          "builtin-globalconfig",
          "user-globalconfig",
          "env-PREFIX",
          "env-DESTDIR",
          "env-NPM_CONFIG_PREFIX",
        ),
        async (installedVer, overrideKind) => {
          const base = await mkdtemp(path.join(posixRoot, "posix-"));
          const home = path.join(base, "home");
          const prefix = path.join(base, "prefix");
          const binDir = path.join(prefix, "bin");
          const relBinDir = path.relative(process.cwd(), binDir);
          const npmCli = path.join(prefix, "lib/node_modules/npm/bin/npm-cli.js");
          await mkdir(home, { recursive: true });
          await mkdir(binDir, { recursive: true });
          await mkdir(path.dirname(npmCli), { recursive: true });
          await writeFile(path.join(binDir, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
          await writeFile(npmCli, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
          await symlink(npmCli, path.join(binDir, "npm"));
          if (installedVer !== undefined) {
            const pkgDir = path.join(prefix, "lib/node_modules/@pumblus/okf-harness");
            await mkdir(pkgDir, { recursive: true });
            await writeFile(
              path.join(pkgDir, "package.json"),
              JSON.stringify({ version: installedVer }),
            );
          }
          if (overrideKind === "builtin-prefix") {
            await writeFile(path.join(prefix, "lib/node_modules/npm/npmrc"), "prefix=/usr/local\n");
          } else if (overrideKind === "builtin-globalconfig") {
            await writeFile(
              path.join(prefix, "lib/node_modules/npm/npmrc"),
              "GLOBALCONFIG=/etc/npmrc\n",
            );
          } else if (overrideKind === "user-globalconfig") {
            await writeFile(path.join(home, ".npmrc"), "globalconfig = /custom/npmrc\n");
          }
          const env: NodeJS.ProcessEnv = {
            PATH: relBinDir,
            HOME: home,
            ...(overrideKind === "env-PREFIX" ? { PREFIX: "/custom" } : {}),
            ...(overrideKind === "env-DESTDIR" ? { DESTDIR: "/stage" } : {}),
            ...(overrideKind === "env-NPM_CONFIG_PREFIX" ? { NPM_CONFIG_PREFIX: "/custom" } : {}),
          };
          const res = await fastDetectGlobalPackageVersion(pkg, env, "darwin", {
            execPath: path.join(binDir, "node"),
            platform: "darwin",
          });
          if (overrideKind === "none") {
            expect(res).toEqual({ hit: true, version: installedVer });
          } else {
            expect(res).toEqual({ hit: false });
          }
        },
      ),
      { numRuns: 24 },
    );

    // 2. Windows layout: never false-positives on stale %APPDATA%\npm under fnm/nvm-windows; respects MSI builtin npmrc
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "fnm-no-builtin",
          "msi-appdata",
          "msi-appdata-etc-override",
          "custom-builtin",
        ),
        fc.option(verArb, { nil: undefined }),
        fc.option(verArb, { nil: undefined }),
        async (layout, nodeDirVer, appdataVer) => {
          const base = await mkdtemp(path.join(root, "win-"));
          const home = path.join(base, "home");
          const nodeDir = path.join(base, "nodejs");
          const appData = path.join(base, "AppData");
          await mkdir(home, { recursive: true });
          await mkdir(path.join(nodeDir, "node_modules/npm"), { recursive: true });
          await mkdir(path.join(appData, "npm/etc"), { recursive: true });
          await writeFile(path.join(nodeDir, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
          await writeFile(path.join(nodeDir, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
          if (nodeDirVer !== undefined) {
            const p = path.join(nodeDir, "node_modules/@pumblus/okf-harness");
            await mkdir(p, { recursive: true });
            await writeFile(path.join(p, "package.json"), JSON.stringify({ version: nodeDirVer }));
          }
          if (appdataVer !== undefined) {
            const p = path.join(appData, "npm/node_modules/@pumblus/okf-harness");
            await mkdir(p, { recursive: true });
            await writeFile(path.join(p, "package.json"), JSON.stringify({ version: appdataVer }));
          }
          if (layout === "msi-appdata" || layout === "msi-appdata-etc-override") {
            await writeFile(
              path.join(nodeDir, "node_modules/npm/npmrc"),
              `prefix=\${APPDATA}\\npm\n`,
            );
          } else if (layout === "custom-builtin") {
            await writeFile(
              path.join(nodeDir, "node_modules/npm/npmrc"),
              "prefix=D:\\custom-npm\n",
            );
          }
          if (layout === "msi-appdata-etc-override") {
            await writeFile(path.join(appData, "npm/etc/npmrc"), "prefix=E:\\override\n");
          }
          const res = await fastDetectGlobalPackageVersion(
            pkg,
            { PATH: nodeDir, HOME: home, APPDATA: appData },
            "win32",
            { execPath: path.join(nodeDir, "node"), platform: "win32" },
          );
          if (layout === "fnm-no-builtin") {
            expect(res).toEqual({ hit: true, version: nodeDirVer });
          } else if (layout === "msi-appdata") {
            expect(res).toEqual({ hit: true, version: appdataVer });
          } else {
            expect(res).toEqual({ hit: false });
          }
        },
      ),
      { numRuns: 24 },
    );
  });
});
