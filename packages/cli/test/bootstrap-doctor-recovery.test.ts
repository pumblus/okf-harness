import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type BootstrapAgent,
  type BootstrapStatus,
  shadowingGlobalInstallCleanupCommand,
} from "@okf-harness/agent-pack";
import { harnessRuntimeVersion } from "@okf-harness/core";
import { describe, expect, it } from "vitest";
import { runDoctor } from "../src/doctor.js";
import {
  addSource,
  compoundingKnowledgeTopic,
  initWs,
  llmWikiV2,
  makeTempDir,
  NO_SUBSTRATE_WORDS,
  okfh,
  okfhText,
  removeRuntimePin,
  scrubOpaqueTokens,
  seedPublicEvolutionWorkspace,
  useFakeDoctorEnv,
  writeFakeExecutable,
} from "./helpers.js";

const execFileAsync = promisify(execFile);

function hasGitOnPath(searchPath: string | undefined): boolean {
  const names = process.platform === "win32" ? ["git.exe", "git.cmd", "git"] : ["git"];
  const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  for (const dir of searchPath?.split(path.delimiter) ?? []) {
    if (!dir) continue;
    for (const c of names) {
      try {
        accessSync(path.join(dir, c), mode);
        return true;
      } catch {}
    }
  }
  return false;
}

const hasGitBinary = hasGitOnPath(process.env.PATH ?? process.env.Path ?? process.env.path);

async function withNoGitPath<T>(fn: () => Promise<T>): Promise<T> {
  const pathKeys = Object.keys(process.env).filter((k) => k.toLowerCase() === "path");
  const keys = [...new Set(["PATH", ...pathKeys])];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of pathKeys) delete process.env[k];
  process.env.PATH = "";
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

async function withFakeBootstrapEnv(
  fn: (p: {
    bin: string;
    claudeHome: string;
    codexHome: string;
    codexStateDirectory: string;
  }) => Promise<void>,
) {
  const root = await makeTempDir("okfh-boot-");
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const codexHome = path.join(home, ".agents");
  const codexStateDirectory = path.join(root, ".codex");
  const claudeHome = path.join(root, ".claude");
  await mkdir(bin, { recursive: true });
  const pathKeys = Object.keys(process.env).filter((k) => k.toLowerCase() === "path");
  const keys = [
    ...new Set(["CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME", "PATH", "USERPROFILE", ...pathKeys]),
  ];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of pathKeys) delete process.env[k];
  process.env.CLAUDE_CONFIG_DIR = claudeHome;
  process.env.CODEX_HOME = codexStateDirectory;
  process.env.HOME = home;
  process.env.PATH = bin;
  delete process.env.USERPROFILE;
  try {
    await fn({ bin, claudeHome, codexHome, codexStateDirectory });
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

describe("@okf-harness/cli bootstrap, doctor, and completion recovery loop", () => {
  it("manages host bootstrap lifecycles, --agents all detection, legacy replacement, drift, and conflicts", async () => {
    for (const sc of [
      {
        agent: "codex",
        homeKey: "codexHome",
        inv: "$okf-harness",
        own: ".agents/skills/okf-harness/SKILL.md",
        other: ".claude/skills/okf-harness/SKILL.md",
      },
      {
        agent: "claude",
        homeKey: "claudeHome",
        inv: "/okf-harness",
        own: ".claude/skills/okf-harness/SKILL.md",
        other: ".agents/skills/okf-harness/SKILL.md",
      },
    ] as const) {
      await withFakeBootstrapEnv(async (p) => {
        const home = p[sc.homeKey];
        const skillPath = path.join(home, "skills/okf-harness/SKILL.md");
        expect((await okfh("bootstrap", "status", "--agents", sc.agent)).exitCode).toBe(1);
        expect(
          (await okfh("bootstrap", "install", "--agents", sc.agent, "--dry-run")).result.data
            .dryRun,
        ).toBe(true);
        await expect(stat(skillPath)).rejects.toMatchObject({ code: "ENOENT" });

        expect((await okfh("bootstrap", "install", "--agents", sc.agent)).exitCode).toBe(0);
        expect(
          await readFile(path.join(home, "skills/okf-harness/references/setup.md"), "utf8"),
        ).toContain(sc.inv);
        expect(
          (await okfh("bootstrap", "status", "--agents", sc.agent)).result.data.status.state,
        ).toBe("installed");

        const ws = path.join(p.codexStateDirectory, `${sc.agent}-ws`);
        expect((await okfh("init", ws, "--name", "AI", "--agents", sc.agent)).exitCode).toBe(0);
        await expect(stat(path.join(ws, sc.own))).resolves.toBeDefined();
        await expect(stat(path.join(ws, sc.other))).rejects.toMatchObject({ code: "ENOENT" });

        expect(
          (await okfh("bootstrap", "uninstall", "--agents", sc.agent, "--dry-run")).exitCode,
        ).toBe(0);
        await expect(stat(skillPath)).resolves.toBeDefined();
        expect((await okfh("bootstrap", "uninstall", "--agents", sc.agent)).exitCode).toBe(0);
        await expect(stat(skillPath)).rejects.toMatchObject({ code: "ENOENT" });
      });
    }

    await withFakeBootstrapEnv(async ({ codexHome, codexStateDirectory, claudeHome, bin }) => {
      const legacyDir = path.join(codexHome, "skills/okf-harness-bootstrap");
      await mkdir(path.join(legacyDir, "references"), { recursive: true });
      await writeFile(
        path.join(legacyDir, "SKILL.md"),
        '---\nname: okf-harness-bootstrap\nmetadata:\n  okf-harness-managed: "true"\n---\n',
      );
      await writeFile(path.join(legacyDir, "references/setup.md"), "managed\n");
      await writeFile(path.join(legacyDir, "notes.md"), "keep me\n");
      expect((await okfh("bootstrap", "install", "--agents", "codex")).exitCode).toBe(0);
      await expect(stat(path.join(legacyDir, "SKILL.md"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await readFile(path.join(legacyDir, "notes.md"), "utf8")).toBe("keep me\n");

      const skillPath = path.join(codexHome, "skills/okf-harness/SKILL.md");
      await rm(path.join(codexHome, "skills/okf-harness/references/setup.md"));
      expect(
        (await okfh("bootstrap", "status", "--agents", "codex")).result.data.status,
      ).toMatchObject({
        state: "version-drifted",
        versionDrift: "unknown",
      });
      await okfh("bootstrap", "install", "--agents", "codex");

      const raw = await readFile(skillPath, "utf8");
      await writeFile(skillPath, raw.replace('  okf-harness-agent: "codex"\n', ""));
      expect(
        (await okfh("bootstrap", "status", "--agents", "codex")).result.data.status.state,
      ).toBe("version-drifted");
      await writeFile(
        skillPath,
        raw.replace('okf-harness-agent: "codex"', 'okf-harness-agent: "claude"'),
      );
      expect(
        (await okfh("bootstrap", "status", "--agents", "codex")).result.data.status.state,
      ).toBe("unmanaged-conflict");

      for (const [ver, drift] of [
        ["0.0.1", "older"],
        ["999.0.0", "newer"],
      ] as const) {
        await writeFile(
          skillPath,
          `---\nname: okf-harness\nmetadata:\n  okf-harness-version: "${ver}"\n  okf-harness-managed: "true"\n  okf-harness-entrypoint: "host"\n  okf-harness-agent: "codex"\n---\n`,
        );
        expect(
          (await okfh("bootstrap", "status", "--agents", "codex")).result.data.status,
        ).toMatchObject({
          state: "version-drifted",
          versionDrift: drift,
        });
      }
      expect((await okfh("bootstrap", "repair", "--agents", "codex")).exitCode).toBe(0);
      await okfh("bootstrap", "uninstall", "--agents", "codex");

      await mkdir(path.join(bin, "codex"));
      const noneDetected = await okfh("bootstrap", "install", "--agents", "all");
      expect(noneDetected.result.data.agents.every((a: { skipped?: boolean }) => a.skipped)).toBe(
        true,
      );
      await rm(path.join(bin, "codex"), { recursive: true });

      await mkdir(codexStateDirectory, { recursive: true });
      const codexOnly = await okfh("bootstrap", "install", "--agents", "all");
      expect(codexOnly.result.data.agents[0].detected).toBe(true);
      expect(codexOnly.result.data.agents[1].skipped).toBe(true);
      await okfh("bootstrap", "uninstall", "--agents", "all");
      await rm(codexStateDirectory, { recursive: true });

      await mkdir(claudeHome, { recursive: true });
      const claudeOnly = await okfh("bootstrap", "install", "--agents", "all");
      expect(claudeOnly.result.data.agents[0].skipped).toBe(true);
      expect(claudeOnly.result.data.agents[1].detected).toBe(true);

      await writeFakeExecutable(bin, "codex");
      await writeFakeExecutable(bin, "claude");
      await mkdir(path.dirname(skillPath), { recursive: true });
      await writeFile(skillPath, "---\nname: okf-harness\n---\n\n# Mine\n");
      const conflictAll = await okfh("bootstrap", "install", "--agents", "all");
      expect(conflictAll.exitCode).toBe(1);
      expect(conflictAll.result.data.agents[0].result.status.state).toBe("unmanaged-conflict");
      expect(conflictAll.result.data.agents[1].result.status.state).toBe("installed");
      expect((await okfh("bootstrap", "uninstall", "--agents", "codex")).exitCode).toBe(1);
      expect(await readFile(skillPath, "utf8")).toContain("# Mine");

      await rm(path.join(codexHome, "skills"), { recursive: true, force: true });
      await writeFile(path.join(codexHome, "skills"), "mine\n");
      expect(
        (await okfh("bootstrap", "status", "--agents", "codex")).result.data.status.state,
      ).toBe("unmanaged-conflict");
      await rm(path.join(codexHome, "skills"));

      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        await okfh("bootstrap", "install", "--agents", "codex");
        await chmod(skillPath, 0o200);
        try {
          expect(
            (await okfh("bootstrap", "status", "--agents", "codex")).result.data.status.state,
          ).toBe("unwritable-target");
        } finally {
          await chmod(skillPath, 0o600);
        }
        await rm(codexHome, { recursive: true, force: true });
        await chmod(path.dirname(codexHome), 0o555);
        try {
          const unwritableAll = await okfh("bootstrap", "repair", "--agents", "all");
          expect(unwritableAll.exitCode).toBe(1);
          expect(unwritableAll.result.data.agents[0].result.status.state).toBe("unwritable-target");
        } finally {
          await chmod(path.dirname(codexHome), 0o755);
        }
      }
    });
  });

  it("runs doctor checks across workspaces, runtime pins, host probes, shadowing globals, and platforms", async () => {
    const env = await useFakeDoctorEnv();
    try {
      const root = await makeTempDir("okfh-doc-");
      const ws = path.join(root, "ai research $draft's");
      const initRes = await okfh("init", ws, "--name", "AI Research", "--agents", "all");
      expect(initRes.exitCode).toBe(0);
      await expect(stat(path.join(ws, ".okfh/recovery/ledger.jsonl"))).resolves.toBeDefined();
      await expect(stat(path.join(ws, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
      await mkdir(env.paths.codexStateDirectory, { recursive: true });
      await mkdir(env.paths.claudeHome, { recursive: true });
      await okfh("bootstrap", "install", "--agents", "all");

      const passRes = await okfh("doctor", "--workspace", ws);
      expect(
        passRes.result.data.checks.filter((c: { status: string }) => c.status === "fail"),
      ).toEqual([]);
      expect(passRes.result.data.summary.fail).toBe(0);
      expect(passRes.result.data.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "runtime-recovery", status: "pass" }),
          expect.objectContaining({ id: "workspace-runtime-pin", status: "pass" }),
          expect.objectContaining({ id: "global-bootstrap-codex", status: "pass" }),
          expect.objectContaining({ id: "workspace-adapter-codex", status: "pass" }),
        ]),
      );
      const recoveryCheck = passRes.result.data.checks.find(
        (c: { id: string }) => c.id === "runtime-recovery",
      );
      expect(scrubOpaqueTokens(JSON.stringify(recoveryCheck))).not.toMatch(NO_SUBSTRATE_WORDS);

      const noGitDoc = await runDoctor({
        startDir: root,
        env: { PATH: "" },
        runExecutable: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      });
      expect(noGitDoc.ok).toBe(true);
      expect(noGitDoc.checks).toContainEqual(
        expect.objectContaining({ id: "runtime-recovery", status: "pass" }),
      );

      await removeRuntimePin(ws);
      const pinWarn = await okfh("doctor", "--workspace", ws);
      expect(pinWarn.result.data.checks).toContainEqual(
        expect.objectContaining({
          id: "workspace-runtime-pin",
          status: "warn",
          details: expect.objectContaining({
            adoptCommand: expect.objectContaining({
              command: "npx",
              args: expect.arrayContaining([`@okf-harness/cli@${harnessRuntimeVersion}`]),
            }),
          }),
        }),
      );

      await rm(path.join(ws, ".agents/skills/okf-harness/references/reconcile.md"));
      expect((await okfh("doctor", "--workspace", ws)).result.data.checks).toContainEqual(
        expect.objectContaining({ id: "workspace-adapter-codex", status: "warn" }),
      );

      const noWsDoc = await runDoctor({ startDir: root });
      expect(noWsDoc.ok).toBe(true);
      expect(noWsDoc.workspace).toBeNull();
      expect(noWsDoc.checks).toContainEqual(
        expect.objectContaining({ id: "workspace-resolution", status: "warn" }),
      );
      const noWs = await okfh("doctor");
      expect(noWs.exitCode).toBe(0);
      expect(noWs.result.workspace).toBeNull();
      expect(noWs.result.warnings).toContainEqual(
        expect.objectContaining({ code: "WORKSPACE_RESOLUTION" }),
      );
      expect((await okfh("doctor", "--dev")).result.data.checks).toContainEqual(
        expect.objectContaining({ id: "runtime-pnpm", status: "pass" }),
      );

      const uninit = path.join(root, "uninit");
      await mkdir(uninit);
      expect((await okfh("doctor", "--workspace", uninit)).exitCode).toBe(1);
      expect((await okfhText("doctor", "--workspace", uninit)).stdout).toContain(
        "FAIL Workspace status:",
      );

      const bin = await makeTempDir("okfh-doc-bin-");
      await writeFakeExecutable(bin, "codex");
      await writeFakeExecutable(bin, "claude");
      const verified = await runDoctor({
        startDir: root,
        env: { PATH: bin },
        runExecutable: async (exe, args) => {
          if (exe === "npm") return { stdout: JSON.stringify({ dependencies: {} }), stderr: "" };
          if (args.join(" ") === "plugin list --json" && exe.endsWith("codex")) {
            const src = { sourceType: "git", source: "https://github.com/pumblus/okf-harness.git" };
            const item = {
              pluginId: "okf-harness@okf-harness",
              marketplaceName: "okf-harness",
              installed: true,
              enabled: true,
              marketplaceSource: src,
            };
            return { stdout: JSON.stringify({ installed: [item] }), stderr: "" };
          }
          if (args.join(" ") === "plugin marketplace list --json")
            return { stdout: "[]", stderr: "" };
          if (args.join(" ") === "plugin list --json" && exe.endsWith("claude")) {
            throw Object.assign(new Error("SECRET err"), {
              code: 12,
              stdout: "SECRET out",
              stderr: "SECRET stderr",
            });
          }
          return { stdout: "1.0.0\n", stderr: "" };
        },
      });
      expect(verified.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "native-integration-codex", status: "pass" }),
          expect.objectContaining({
            id: "native-integration-claude",
            status: "warn",
            details: expect.objectContaining({ outcome: "unavailable", exitCode: 12 }),
          }),
        ]),
      );
      expect(JSON.stringify(verified)).not.toContain("SECRET");

      const localBin = path.join(root, "node_modules/.bin");
      const globalBin = path.join(root, "global-bin");
      await writeFakeExecutable(localBin, "okfh");
      expect(
        (
          await runDoctor({
            startDir: root,
            env: { PATH: localBin },
            runExecutable: async (exe) =>
              exe === "npm" ? { stdout: "{}", stderr: "" } : { stdout: "1.0\n", stderr: "" },
          })
        ).checks,
      ).toContainEqual(expect.objectContaining({ id: "runtime-shadowing-global", status: "pass" }));

      await writeFakeExecutable(globalBin, "okfh");
      const shadowed = await runDoctor({
        startDir: root,
        env: { PATH: [localBin, globalBin].join(path.delimiter) },
        runExecutable: async (exe) =>
          exe === "npm"
            ? {
                stdout: JSON.stringify({
                  dependencies: { "@pumblus/okf-harness": { version: "0.5.4" } },
                }),
                stderr: "",
              }
            : { stdout: "1.0\n", stderr: "" },
      });
      expect(shadowed.checks).toContainEqual(
        expect.objectContaining({
          id: "runtime-shadowing-global",
          status: "warn",
          details: expect.objectContaining({
            clearingCommand: [
              shadowingGlobalInstallCleanupCommand.command,
              ...shadowingGlobalInstallCleanupCommand.args,
            ].join(" "),
          }),
        }),
      );

      expect(
        (
          await runDoctor({
            startDir: root,
            readBootstrapStatus: async () => {
              throw new Error("boom");
            },
          })
        ).checks,
      ).toContainEqual(expect.objectContaining({ id: "global-bootstrap-codex", status: "warn" }));

      const fakeStatus = (a: BootstrapAgent, ov: Partial<BootstrapStatus>): BootstrapStatus => ({
        agent: a,
        skillName: "okf-harness",
        targetDirectory: tmpdir(),
        skillDirectory: tmpdir(),
        skillPath: tmpdir(),
        state: "installed",
        expectedVersion: "0.0.0",
        managed: true,
        detection: {
          agent: a,
          label: a,
          detected: true,
          executable: { command: a, detected: true },
          userStateDirectory: { path: tmpdir(), detected: true },
        },
        next: [],
        ...ov,
      });
      expect(
        (
          await runDoctor({
            startDir: root,
            readBootstrapStatus: async ({ agent }) =>
              fakeStatus(
                agent,
                agent === "codex"
                  ? { state: "unwritable-target", blockedPath: "/blocked", reason: "ro" }
                  : {},
              ),
          })
        ).checks,
      ).toContainEqual(
        expect.objectContaining({
          id: "global-bootstrap-codex",
          details: expect.objectContaining({ blockedPath: "/blocked" }),
        }),
      );

      const noPnpm = async (exe: string) => {
        if (exe === "pnpm") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return { stdout: "1.0\n", stderr: "" };
      };
      expect((await runDoctor({ startDir: root, runExecutable: noPnpm })).ok).toBe(true);
      expect((await runDoctor({ startDir: root, dev: true, runExecutable: noPnpm })).ok).toBe(
        false,
      );

      const winShells: boolean[] = [];
      const winRes = await runDoctor({
        startDir: root,
        dev: true,
        runtimePlatform: "win32",
        runExecutable: async (exe, _a, opts) => {
          winShells.push(opts.shell === true);
          return { stdout: exe === "pnpm" ? "11.0.6\n" : "1.0\n", stderr: "" };
        },
      });
      expect(winRes.ok).toBe(true);
      expect(winShells.some(Boolean)).toBe(true);
    } finally {
      await env.restore();
    }
  });

  it("drives history, checkpoint, legacy adoption, and restore without git or git vocabulary", {
    timeout: 30_000,
  }, async () => {
    await withNoGitPath(async () => {
      const [
        { root, workspace },
        { workspace: bareLegacy },
        { workspace: emptyDirLegacy },
        { workspace: eWs, llmWikiInput, llmWiki },
      ] = await Promise.all([
        initWs(),
        initWs("none", "bare-legacy"),
        initWs("none", "empty-dir-legacy"),
        makeTempDir("okfh-rec-").then(seedPublicEvolutionWorkspace),
      ]);

      await expect(
        stat(path.join(workspace, ".okfh/recovery/ledger.jsonl")),
      ).resolves.toBeDefined();
      await expect(stat(path.join(workspace, ".git"))).rejects.toMatchObject({ code: "ENOENT" });

      const initHist = await okfh("history", "--workspace", workspace);
      expect(initHist.result.data.completions).toEqual([]);
      expect(scrubOpaqueTokens(JSON.stringify(initHist.result))).not.toMatch(NO_SUBSTRATE_WORDS);

      const notWs = path.join(root, "not-ws");
      await mkdir(notWs);
      expect((await okfh("history", "--workspace", notWs)).error.error.code).toBe("CONFIG_INVALID");
      expect(
        (await okfh("checkpoint", "--judgment", "x", "--workspace", notWs)).error.error.code,
      ).toBe("CONFIG_INVALID");
      expect(
        (await okfh("checkpoint", "--judgment", "   ", "--workspace", workspace)).error.error.code,
      ).toBe("JUDGMENT_REQUIRED");
      expect(
        (await okfh("restore", "completion_missing", "--workspace", workspace)).error.error.code,
      ).toBe("COMPLETION_NOT_FOUND");

      await Promise.all([
        rm(path.join(bareLegacy, ".okfh/recovery"), { recursive: true, force: true }),
        rm(path.join(emptyDirLegacy, ".okfh/recovery"), { recursive: true, force: true }).then(() =>
          mkdir(path.join(emptyDirLegacy, ".git"), { recursive: true }),
        ),
      ]);
      const adopted = await okfh("checkpoint", "--judgment", "Adopted.", "--workspace", bareLegacy);
      expect(adopted.exitCode).toBe(0);
      expect((await okfh("history", "--workspace", bareLegacy)).result.data.completions).toEqual([
        adopted.result.data.completion,
      ]);
      await expect(
        stat(path.join(bareLegacy, ".okfh/recovery/ledger.jsonl")),
      ).resolves.toBeDefined();
      await expect(stat(path.join(bareLegacy, ".git"))).rejects.toMatchObject({ code: "ENOENT" });

      const adoptedEmptyDir = await okfh(
        "checkpoint",
        "--judgment",
        "Adopted empty dir.",
        "--workspace",
        emptyDirLegacy,
      );
      expect(adoptedEmptyDir.exitCode).toBe(0);
      expect(scrubOpaqueTokens(adoptedEmptyDir.stdout)).not.toMatch(NO_SUBSTRATE_WORDS);
      await expect(
        stat(path.join(emptyDirLegacy, ".okfh/recovery/ledger.jsonl")),
      ).resolves.toBeDefined();
      expect(
        (await okfh("history", "--workspace", emptyDirLegacy)).result.data.completions,
      ).toEqual([adoptedEmptyDir.result.data.completion]);

      const topic = path.join(eWs, "wiki/topics/compounding-knowledge.md");
      const hallucinated = path.join(eWs, "wiki/topics/hallucinated.md");
      const outputs: string[] = [];
      const recCmd = async (...args: string[]) => {
        const res = await okfh(...args);
        outputs.push(res.stdout, res.stderr);
        return res;
      };

      const c1 = await recCmd("checkpoint", "--judgment", "Initial cycle.", "--workspace", eWs);
      expect(Object.keys(c1.result.data.completion).sort()).toEqual(["id", "judgment"]);

      await writeFile(llmWikiInput, llmWikiV2);
      const rev = await addSource(eWs, llmWikiInput);
      const v2Text = compoundingKnowledgeTopic("Updated v2 synthesis.");
      await writeFile(topic, v2Text);
      await okfh(
        "source",
        "reconcile",
        llmWiki.id,
        rev.id,
        "--note",
        "Reconciled.",
        "--workspace",
        eWs,
      );
      const c2 = await recCmd("checkpoint", "--judgment", "Folded revision.", "--workspace", eWs);

      await writeFile(topic, compoundingKnowledgeTopic("Dirty edit."));
      const dirtyRestore = await recCmd(
        "restore",
        c1.result.data.completion.id,
        "--workspace",
        eWs,
      );
      expect(dirtyRestore.error.error.code).toBe("WORKSPACE_NOT_SEALED");

      await writeFile(hallucinated, "---\ntype: Topic\ntitle: Bad\n---\n# Bad\n");
      const c3 = await recCmd("checkpoint", "--judgment", "Bad rewrite.", "--workspace", eWs);

      const back = await recCmd("restore", c2.result.data.completion.id, "--workspace", eWs);
      expect(back.exitCode).toBe(0);
      expect(await readFile(topic, "utf8")).toBe(v2Text);
      await expect(stat(hallucinated)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await recCmd("history", "--workspace", eWs)).result.data.completions).toEqual([
        c3.result.data.completion,
        c2.result.data.completion,
        c1.result.data.completion,
      ]);

      const forward = await recCmd("restore", c3.result.data.completion.id, "--workspace", eWs);
      expect(forward.exitCode).toBe(0);
      await expect(stat(hallucinated)).resolves.toBeDefined();
      expect(scrubOpaqueTokens(outputs.join(""))).not.toMatch(NO_SUBSTRATE_WORDS);
    });
  });

  it.runIf(hasGitBinary)(
    "preserves legacy .git workspace compatibility and empty .git adoption for history, checkpoint, and restore",
    { timeout: 30_000 },
    async () => {
      const [{ workspace: legacyWs }, { workspace: emptyLegacyWs }] = await Promise.all([
        initWs("none", "legacy-compat-cli"),
        initWs("none", "legacy-empty-cli"),
      ]);
      await Promise.all([
        rm(path.join(legacyWs, ".okfh/recovery"), { recursive: true, force: true }),
        rm(path.join(emptyLegacyWs, ".okfh/recovery"), { recursive: true, force: true }),
      ]);

      const gitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      };
      const git = (...args: string[]) => execFileAsync("git", args, { cwd: legacyWs, env: gitEnv });
      const commitArgs = [
        "-c",
        "user.name=OKF Harness",
        "-c",
        "user.email=workspace@okf-harness.local",
        "-c",
        "commit.gpgSign=false",
        "commit",
        "--quiet",
        "--no-verify",
      ];

      await git("init", "--quiet");
      await git("add", "--all");
      await git(...commitArgs, "-m", "OKF Harness workspace initialized");

      const topicPath = path.join(legacyWs, "wiki/topics/legacy.md");
      await mkdir(path.dirname(topicPath), { recursive: true });
      await writeFile(topicPath, "---\ntype: Topic\ntitle: Legacy\n---\n# Legacy v1\n", "utf8");
      await git("add", "--all");
      await git(...commitArgs, "-m", "OKF Harness workspace checkpoint", "-m", "Legacy v1.");

      const hist1 = await okfh("history", "--workspace", legacyWs);
      expect(hist1.exitCode).toBe(0);
      expect(hist1.result.data.completions).toHaveLength(1);
      expect(hist1.result.data.completions[0].judgment).toBe("Legacy v1.");
      expect(scrubOpaqueTokens(hist1.stdout)).not.toMatch(NO_SUBSTRATE_WORDS);

      await writeFile(topicPath, "---\ntype: Topic\ntitle: Legacy\n---\n# Legacy v2\n", "utf8");
      const cp2 = await okfh("checkpoint", "--judgment", "Legacy v2.", "--workspace", legacyWs);
      expect(cp2.exitCode).toBe(0);
      expect(scrubOpaqueTokens(cp2.stdout)).not.toMatch(NO_SUBSTRATE_WORDS);

      const restore1 = await okfh(
        "restore",
        hist1.result.data.completions[0].id,
        "--workspace",
        legacyWs,
      );
      expect(restore1.exitCode).toBe(0);
      expect(scrubOpaqueTokens(restore1.stdout)).not.toMatch(NO_SUBSTRATE_WORDS);
      expect(await readFile(topicPath, "utf8")).toContain("# Legacy v1");

      const restore2 = await okfh(
        "restore",
        cp2.result.data.completion.id,
        "--workspace",
        legacyWs,
      );
      expect(restore2.exitCode).toBe(0);
      expect(await readFile(topicPath, "utf8")).toContain("# Legacy v2");

      // Empty legacy .git repository adopts built-in .okfh/recovery/ on first checkpoint
      await execFileAsync("git", ["init", "--quiet"], { cwd: emptyLegacyWs, env: gitEnv });
      const adoptedEmpty = await okfh(
        "checkpoint",
        "--judgment",
        "Adopted empty.",
        "--workspace",
        emptyLegacyWs,
      );
      expect(adoptedEmpty.exitCode).toBe(0);
      expect(scrubOpaqueTokens(adoptedEmpty.stdout)).not.toMatch(NO_SUBSTRATE_WORDS);
      await expect(
        stat(path.join(emptyLegacyWs, ".okfh/recovery/ledger.jsonl")),
      ).resolves.toBeDefined();
      expect((await okfh("history", "--workspace", emptyLegacyWs)).result.data.completions).toEqual(
        [adoptedEmpty.result.data.completion],
      );
    },
  );
});
