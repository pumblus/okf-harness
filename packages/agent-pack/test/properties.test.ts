import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  agentAdapters,
  bootstrapAgents,
  installAgentAdapters,
  nativeIntegrationProfile,
  oldWorkflowSkillNames,
  renderAgentAdapter,
  renderBootstrapAgent,
  renderPortableAgent,
  shouldUseWindowsShell,
  supportedNativeIntegrationProfiles,
  verifyNativeIntegration,
  windowsShellInvocation,
} from "../src/index.js";

async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "okfh-pack-prop-"));
  onTestFinished(() => rm(dir, { force: true, recursive: true }));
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

  it("[b620d0d, edccce8] preserves arbitrary user prose outside managed blocks, backs up legacy skills, and blocks symlink escapes", async () => {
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

    // Symlink escape must reject with PATH_OUTSIDE_WORKSPACE
    const symWs = path.join(root, "sym-ws");
    await mkdir(symWs, { recursive: true });
    await symlink(path.join(outside, "AGENTS.md"), path.join(symWs, "AGENTS.md"));
    await expect(
      installAgentAdapters({ workspaceRoot: symWs, adapter: "codex" }),
    ).rejects.toMatchObject({
      code: "PATH_OUTSIDE_WORKSPACE",
    });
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
});
