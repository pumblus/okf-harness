import {
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { harnessRuntimeVersion, parseWorkspaceConfig } from "@okf-harness/core";
import { describe, expect, it } from "vitest";
import {
  initWs,
  makeTempDir,
  NO_SUBSTRATE_WORDS,
  okfh,
  okfhText,
  removeRuntimePin,
  scrubOpaqueTokens,
  useFakeDoctorEnv,
} from "./helpers.js";

const NEXT_INIT =
  "Ask your agent to initialize this folder as an OKF Harness workspace before continuing.";
const NEXT_CONFORMANCE =
  "Ask your agent to fix OKF conformance before answering from this workspace.";
const NEXT_FINDINGS =
  "Ask your agent to handle the check findings before answering from this workspace.";
const NEXT_LOCAL =
  "Ask your agent to add one local source file, such as a PDF or Markdown note, to this workspace.";
const NEXT_URL =
  "Ask your agent to add a local source file or save the webpage content as a file; URL sources are pointers only.";
const NEXT_WIKI =
  "Ask your agent to update the wiki with citations from the registered local source.";
const NEXT_ANSWER =
  "Ask your agent to answer these questions from synthesized wiki evidence: what is the source mainly about, what are its key conclusions, and where does the evidence come from?";

describe("@okf-harness/cli init, status, check, adopt-runtime, agent install, and smoke", () => {
  it("validates init flags, adapters, dry-run, built-in recovery without git, non-empty, log removal, and nesting", async () => {
    const root = await makeTempDir("okfh-init-");
    const ws1 = path.join(root, "ws-no-agent");
    expect((await okfh("init", ws1, "--name", "AI Research")).error).toMatchObject({
      command: "init",
      error: { code: "AGENT_TARGET_REQUIRED" },
    });
    expect((await okfh("init", ws1, "--name", "AI Research", "--git")).error).toMatchObject({
      error: { code: "commander.unknownOption" },
    });
    expect((await okfh("init", ws1)).error).toMatchObject({
      error: {
        code: "commander.missingMandatoryOptionValue",
        message: "error: required option '--name <name>' not specified",
      },
    });

    const dryWs = path.join(root, "ws-dry");
    const dry = await okfh("init", dryWs, "--name", "AI Research", "--agents", "all", "--dry-run");
    expect(dry.result.data).toMatchObject({
      dryRun: true,
      plannedFiles: expect.arrayContaining([
        "okfh.config.yaml",
        "wiki/index.md",
        "CLAUDE.md",
        "AGENTS.md",
        ".claude/skills/okf-harness/SKILL.md",
        ".agents/skills/okf-harness/SKILL.md",
      ]),
    });
    await expect(stat(dryWs)).rejects.toMatchObject({ code: "ENOENT" });

    const bin = path.join(root, "bin");
    await mkdir(bin);
    const codexBin = path.join(bin, process.platform === "win32" ? "codex.CMD" : "codex");
    await writeFile(codexBin, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
    if (process.platform !== "win32") await chmod(codexBin, 0o755);
    const origPath = process.env.PATH;
    const origShell = process.env.SHELL;
    const codexWs = path.join(root, "AI Research 研究");
    process.env.PATH = [bin, origPath].filter(Boolean).join(path.delimiter);
    if (process.platform === "win32") process.env.SHELL = "cmd.exe";
    try {
      const res = await okfh("init", codexWs, "--name", "AI Research", "--agents", "codex");
      expect(res.result.data).toMatchObject({
        name: "AI Research",
        lint: { ok: true },
        agents: { requested: "codex" },
        refresh: { agentClient: "codex", commands: [expect.any(String), "codex"] },
      });
    } finally {
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
      if (origShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = origShell;
    }
    const cfg = await readFile(path.join(codexWs, "okfh.config.yaml"), "utf8");
    expect(parseWorkspaceConfig(cfg)).toMatchObject({
      ok: true,
      config: { version: "0.1", runtime: { version: harnessRuntimeVersion } },
    });
    await expect(
      stat(path.join(codexWs, ".claude/skills/okf-harness/SKILL.md")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    await expect(stat(path.join(codexWs, "wiki/log.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await okfh("read", "log", "--workspace", codexWs)).error.error.code).toBe(
      "TARGET_NOT_FOUND",
    );
    await writeFile(path.join(codexWs, "wiki/log.md"), "# Log\n");
    expect((await okfh("read", "log", "--workspace", codexWs)).error.error.code).toBe(
      "TARGET_NOT_FOUND",
    );

    const nested = path.join(codexWs, "nested");
    expect(
      (await okfh("init", nested, "--name", "Nested", "--agents", "codex")).error.error.code,
    ).toBe("INIT_NESTED_WORKSPACE");

    const nonEmpty = path.join(root, "non-empty");
    await mkdir(nonEmpty);
    await writeFile(path.join(nonEmpty, "keep.txt"), "do not overwrite\n");
    expect(
      (await okfh("init", nonEmpty, "--name", "NonEmpty", "--agents", "codex")).error.error.code,
    ).toBe("INIT_NOT_EMPTY");
    expect(await readFile(path.join(nonEmpty, "keep.txt"), "utf8")).toBe("do not overwrite\n");

    const noGitWs = path.join(root, "built-in-recovery");
    const pathKeys = Object.keys(process.env).filter((k) => k.toLowerCase() === "path");
    const savedPathKeys = [...new Set(["PATH", ...pathKeys])];
    const savedPaths = Object.fromEntries(savedPathKeys.map((k) => [k, process.env[k]]));
    for (const k of pathKeys) delete process.env[k];
    process.env.PATH = "";
    try {
      const noGit = await okfh("init", noGitWs, "--name", "Standalone", "--agents", "none");
      expect(noGit.exitCode).toBe(0);
      expect(scrubOpaqueTokens(noGit.stdout)).not.toMatch(NO_SUBSTRATE_WORDS);
      expect(scrubOpaqueTokens(noGit.stderr)).not.toMatch(NO_SUBSTRATE_WORDS);
      await expect(stat(path.join(noGitWs, ".okfh/recovery/ledger.jsonl"))).resolves.toBeDefined();
      await expect(stat(path.join(noGitWs, ".git"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      for (const k of savedPathKeys) {
        if (savedPaths[k] === undefined) delete process.env[k];
        else process.env[k] = savedPaths[k];
      }
    }
  });

  it("reports aligned status and check envelopes, human outputs, currency states, and next steps", async () => {
    expect((await okfh("lint")).error).toMatchObject({
      command: "lint",
      error: { code: "commander.unknownCommand" },
    });

    const [
      { root, workspace },
      { workspace: urlWs },
      { workspace: blockedWs },
      { workspace: badMfWs },
      { workspace: badCfgWs },
    ] = await Promise.all([initWs(), initWs(), initWs(), initWs(), initWs()]);
    const st = await okfh("status", "--workspace", workspace);
    expect(st.result).toMatchObject({
      ok: true,
      command: "status",
      data: {
        initialized: true,
        inbox: { count: 0, files: [] },
        check: { status: "ready", okfVersion: "0.1" },
      },
      next: [NEXT_LOCAL],
    });
    expect(st.result.data).not.toHaveProperty("okfConformance");
    expect((await okfhText("status", "--workspace", workspace)).stdout).toBe(
      `OK status\nNext: ${NEXT_LOCAL}\n`,
    );

    // Pending inbox files are surfaced in status JSON and human output without auto-registering.
    await writeFile(path.join(workspace, "raw/inbox/.DS_Store"), "ignore");
    await writeFile(path.join(workspace, "raw/inbox/drop-one.md"), "# Dropped\n");
    const stOneInbox = await okfh("status", "--workspace", workspace);
    expect(stOneInbox.result.data.inbox).toEqual({
      count: 1,
      files: [
        expect.objectContaining({
          name: "drop-one.md",
          path: "raw/inbox/drop-one.md",
          size: 10,
        }),
      ],
    });
    expect(stOneInbox.result.next).toEqual([NEXT_LOCAL]);
    expect((await okfhText("status", "--workspace", workspace)).stdout).toBe(
      `OK status\nInbox: 1 pending file\nNext: ${NEXT_LOCAL}\n`,
    );
    await writeFile(path.join(workspace, "raw/inbox/drop-two.txt"), "second");
    expect((await okfhText("status", "--workspace", workspace)).stdout).toBe(
      `OK status\nInbox: 2 pending files\nNext: ${NEXT_LOCAL}\n`,
    );
    await rm(path.join(workspace, "raw/inbox/drop-one.md"));
    await rm(path.join(workspace, "raw/inbox/drop-two.txt"));
    await rm(path.join(workspace, "raw/inbox/.DS_Store"));

    const chk = await okfh("check", "--workspace", workspace);
    expect(chk.result).toMatchObject({
      ok: true,
      command: "check",
      data: { status: "ready", currency: { sealed: true, promotedSources: 0 } },
      next: [NEXT_LOCAL],
    });
    const chkTxt = (await okfhText("check", "--workspace", workspace)).stdout;
    expect(chkTxt).toContain("Status: Ready");
    expect(chkTxt).toContain("Currency: no promoted sources to reconcile");

    await okfh("source", "add", "https://example.com/a", "--workspace", urlWs);
    expect((await okfh("status", "--workspace", urlWs)).result.next).toEqual([NEXT_URL]);
    expect((await okfh("check", "--workspace", urlWs)).result.next).toEqual([NEXT_URL]);

    const paper = path.join(root, "paper.md");
    await writeFile(paper, "# Paper v1\n");
    const added = await okfh("source", "add", paper, "--workspace", workspace);
    expect((await okfh("status", "--workspace", workspace)).result.next).toEqual([NEXT_WIKI]);
    expect((await okfh("check", "--workspace", workspace)).result.next).toEqual([NEXT_WIKI]);

    await mkdir(path.join(workspace, "wiki/references"), { recursive: true });
    await writeFile(
      path.join(workspace, "wiki/references/paper.md"),
      `---\ntype: Reference\ntitle: Paper\nokfh:\n  source_id: ${added.result.data.source.id}\n---\n# Paper\n`,
    );
    expect((await okfhText("check", "--workspace", workspace)).stdout).toContain(
      "Currency: sealed",
    );

    await writeFile(paper, "# Paper v2\n");
    await okfh("source", "add", paper, "--workspace", workspace);
    const unsealedTxt = await okfhText("check", "--workspace", workspace);
    expect(unsealedTxt.exitCode).toBe(0);
    expect(unsealedTxt.stdout).toContain("Currency: not sealed (paper.md)");

    await writeFile(path.join(workspace, added.result.data.source.path), "# Tampered\n");
    const driftedSt = await okfh("status", "--workspace", workspace);
    expect(driftedSt.result.data.check.status).toBe("needs_attention");
    expect(driftedSt.result.next).toEqual([NEXT_FINDINGS]);
    const driftedChk = await okfh("check", "--workspace", workspace);
    expect(driftedChk.exitCode).toBe(0);
    expect(driftedChk.result.next).toEqual([NEXT_FINDINGS]);

    await writeFile(path.join(blockedWs, "wiki/topics/bad.md"), "# Missing fm\n");
    const blockedSt = await okfh("status", "--workspace", blockedWs);
    expect(blockedSt.exitCode).toBe(1);
    expect(blockedSt.result.next).toEqual([NEXT_CONFORMANCE]);
    const blockedChk = await okfh("check", "--workspace", blockedWs);
    expect(blockedChk.exitCode).toBe(1);
    expect(blockedChk.result.next).toEqual([NEXT_CONFORMANCE]);

    await writeFile(path.join(badMfWs, ".okfh/manifest.jsonl"), "not-json\n");
    expect((await okfhText("check", "--workspace", badMfWs)).stdout).toContain(
      "Currency: not sealed (MANIFEST_INVALID)",
    );

    await writeFile(path.join(badCfgWs, "okfh.config.yaml"), "not: valid\n");
    expect(
      (await okfh("check", "--workspace", badCfgWs)).result.data.currency.diagnostics,
    ).toContainEqual(expect.objectContaining({ code: "CONFIG_INVALID" }));

    const notInit = path.join(root, "not-a-ws");
    await mkdir(notInit);
    expect((await okfh("check", "--workspace", notInit)).error).toMatchObject({
      error: { code: "WORKSPACE_NOT_INITIALIZED" },
      next: [NEXT_INIT],
    });
    expect((await okfh("status", "--workspace", notInit)).result).toMatchObject({
      ok: false,
      data: { initialized: false },
      next: [NEXT_INIT],
    });
    const failedTxt = await okfhText("status", "--workspace", notInit);
    expect(failedTxt.exitCode).toBe(1);
    expect(failedTxt.stdout).toBe(`FAILED status\nNext: ${NEXT_INIT}\n`);

    const filePath = path.join(root, "file-ws");
    await writeFile(filePath, "file\n");
    expect((await okfh("check", "--workspace", filePath)).error.error.code).toBe(
      "WORKSPACE_NOT_INITIALIZED",
    );
  });

  it("handles adopt-runtime, agent install/backup/safety, terminal-native flow, and example workspace", async () => {
    const [{ root, workspace }, { workspace: agentWs }, { workspace: smokeWs }] = await Promise.all(
      [initWs(), initWs(), initWs("all", "smoke-ws")],
    );
    const cfgPath = path.join(workspace, "okfh.config.yaml");
    await removeRuntimePin(workspace);
    await writeFile(cfgPath, `${await readFile(cfgPath, "utf8")}# keep me\n`);

    expect(
      (await okfh("adopt-runtime", "--workspace", workspace, "--dry-run")).result.data.state,
    ).toBe("would-record");
    expect((await okfh("adopt-runtime", "--workspace", workspace)).result.data.state).toBe(
      "recorded",
    );
    expect(await readFile(cfgPath, "utf8")).toContain("# keep me");
    expect((await okfh("adopt-runtime", "--workspace", workspace)).result.data.state).toBe(
      "already-pinned",
    );
    expect((await okfh("adopt-runtime", "--workspace", root)).error.error.code).toBe(
      "CONFIG_INVALID",
    );

    await writeFile(
      cfgPath,
      (await readFile(cfgPath, "utf8")).replace(
        /runtime:\n {2}version: .*\n/,
        "runtime:\n  version: latest\n",
      ),
    );
    expect((await okfh("adopt-runtime", "--workspace", workspace)).error.error.code).toBe(
      "CONFIG_INVALID",
    );

    const oldSkillDir = path.join(agentWs, ".agents/skills/okf-harness-query");
    await mkdir(oldSkillDir, { recursive: true });
    await writeFile(path.join(oldSkillDir, "SKILL.md"), "---\nname: okf-harness-query\n---\n");
    await writeFile(path.join(oldSkillDir, "notes.md"), "custom notes\n");
    const emptyBin = path.join(root, "empty-bin");
    await mkdir(emptyBin);
    const prevPath = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      const inst = await okfh("agent", "install", "codex", "--workspace", agentWs);
      expect(inst.exitCode).toBe(0);
      expect(inst.result.data.refresh).not.toHaveProperty("commands");
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
    await expect(stat(oldSkillDir)).rejects.toMatchObject({ code: "ENOENT" });
    const backups = await readdir(path.join(agentWs, ".okfh/backups/agent-skills"), {
      recursive: true,
    });
    expect(backups.some((p) => p.endsWith("notes.md"))).toBe(true);

    const outside = path.join(root, "outside-adapter");
    await mkdir(outside);
    await writeFile(path.join(outside, "sentinel.txt"), "unchanged\n");
    await rm(path.join(agentWs, ".agents"), { recursive: true });
    await symlink(
      outside,
      path.join(agentWs, ".agents"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const escaped = await okfh("agent", "install", "codex", "--workspace", agentWs);
    expect(escaped.exitCode).toBe(1);
    expect(escaped.error).toMatchObject({
      workspace: await realpath(agentWs),
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });
    expect(await readdir(outside)).toEqual(["sentinel.txt"]);
    expect((await okfh("agent", "install", "codex", "--workspace", outside)).error.error.code).toBe(
      "WORKSPACE_NOT_INITIALIZED",
    );

    const fakeEnv = await useFakeDoctorEnv();
    try {
      const doc = await okfh("doctor", "--workspace", smokeWs);
      expect(doc.result.data.checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "workspace-adapter-claude", status: "pass" }),
          expect.objectContaining({ id: "workspace-adapter-codex", status: "pass" }),
        ]),
      );
    } finally {
      await fakeEnv.restore();
    }
    const smokeSrc = path.join(root, "OKF Harness test source.md");
    await writeFile(smokeSrc, "# LLM Wiki\n\nSmoke.\n");
    const smokeAdded = await okfh("source", "add", smokeSrc, "--workspace", smokeWs);
    expect(
      (await okfh("ingest", "plan", smokeAdded.result.data.source.id, "--workspace", smokeWs))
        .exitCode,
    ).toBe(0);
    expect((await okfh("graph", "--workspace", smokeWs)).exitCode).toBe(0);

    const exWs = path.resolve("examples/ai-research-workspace");
    const exChk = await okfh("check", "--workspace", exWs);
    expect(exChk.result).toMatchObject({ data: { status: "ready" }, next: [NEXT_ANSWER] });
    const exEv = await okfh(
      "evidence",
      "What is this source mainly about? What are its key conclusions? Where does the evidence come from?",
      "--workspace",
      exWs,
    );
    expect(exEv.result.data.evidence.map((e: { conceptId: string }) => e.conceptId)).toEqual(
      expect.arrayContaining(["references/llm-wiki-field-note", "topics/llm-wiki"]),
    );
    expect(JSON.stringify(exEv.result)).not.toContain(
      "This synthetic note is a small example source",
    );
  });
});
