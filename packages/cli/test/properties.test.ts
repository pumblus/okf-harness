import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import * as pack from "@okf-harness/agent-pack";
import * as core from "@okf-harness/core";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { runDoctor } from "../src/doctor.js";
import { humanCheck, type JsonEnvelope, runCli } from "../src/index.js";
import {
  CliProgram,
  CliUsageError,
  commandFromArgv,
  createWorkspaceRefreshHint,
  GraphOpenError,
  openGraphReport,
  parseIntegerOption,
} from "../src/router.js";
import {
  addSource,
  makeTempDir,
  NO_SUBSTRATE_WORDS,
  okfh,
  removeRuntimePin,
  scrubOpaqueTokens,
  writeFakeExecutable,
} from "./helpers.js";

const NO_SUBSTRATE_ALL = /\b(?:git|commit|branch|HEAD|hash)\b|\.git(?:ignore)?\b/i;

const KNOWN_COMMANDS = new Set([
  "init",
  "status",
  "check",
  "adopt-runtime",
  "search",
  "evidence",
  "read",
  "graph",
  "checkpoint",
  "restore",
  "history",
  "doctor",
  "source",
  "ingest",
  "agent",
  "bootstrap",
]);

describe("@okf-harness/cli formal invariants & historical bug properties", () => {
  it("[CE-13, 0534a40] strictly validates integer options and rejects partial/non-integer strings", () => {
    fc.assert(
      fc.property(fc.maxSafeInteger(), fc.constantFrom("", " ", "\t"), (n, pad) => {
        expect(parseIntegerOption(`${pad}${n}${pad}`)).toBe(n);
      }),
      { numRuns: 150 },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc
            .tuple(fc.integer(), fc.stringMatching(/^[a-zA-Z_!@#$%^&*]+$/))
            .map(([n, s]) => `${n}${s}`),
          fc.constantFrom(
            "",
            "   ",
            "NaN",
            "Infinity",
            "-Infinity",
            "1.5",
            "0x10",
            "1e5",
            "9007199254740992",
          ),
        ),
        (bad) => {
          expect(() => parseIntegerOption(bad)).toThrow(CliUsageError);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("[CE-13, c58beb8, c9717d1, 0534a40] routes commands, rejects unknown/retired commands and flags, and preserves two-word error commands", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .stringMatching(/^[a-zA-Z0-9_/.-]{1,16}$/)
          .filter((s) => s !== "--" && s !== "-h" && s !== "--help"),
        fc.constantFrom("status", "check", "history", "graph"),
        fc.boolean(),
        async (wsVal, cmd, inlineEq) => {
          const prefix = inlineEq ? [`--workspace=${wsVal}`] : ["--workspace", wsVal];
          const argv = ["node", "okfh", ...prefix, cmd, "--json"];
          expect(commandFromArgv(argv)).toBe(cmd);

          let capturedWs: unknown;
          const prog = new CliProgram();
          prog
            .command(cmd)
            .option("--workspace <path>", "ws")
            .option("--json", "json")
            .action((_args, opts) => {
              capturedWs = opts.workspace;
            });
          await prog.parseAsync(argv);
          expect(capturedWs).toBe(wsVal);
        },
      ),
      { numRuns: 100 },
    );

    // Leading-dash positional targets after -- must never be parsed as flags
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^-{1,2}[a-z0-9_-]{1,12}$/), async (dashTarget) => {
        let seenArgs: string[] = [];
        const prog = new CliProgram();
        prog
          .command("read <target>")
          .option("--json", "json")
          .action((args) => {
            seenArgs = args;
          });
        await prog.parseAsync(["node", "okfh", "read", "--json", "--", dashTarget]);
        expect(seenArgs).toEqual([dashTarget]);
      }),
      { numRuns: 60 },
    );

    // Unknown and retired verbs (including `lint`) must fail closed with nonzero exit and exact JSON command
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant("lint"),
          fc.stringMatching(/^[a-z][a-z0-9-]{1,14}$/).filter((v) => !KNOWN_COMMANDS.has(v)),
        ),
        async (verb) => {
          const res = await okfh(verb);
          expect(res.exitCode).toBe(1);
          expect(res.stdout).toBe("");
          expect(res.error).toMatchObject({
            ok: false,
            command: verb,
            error: { code: "commander.unknownCommand" },
          });
        },
      ),
      { numRuns: 30 },
    );

    // Unknown and retired flags on `init` (including `--git`) must fail closed
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constant("--git"),
          fc
            .stringMatching(/^--[a-z][a-z-]{1,12}$/)
            .filter((f) => !["--name", "--agents", "--dry-run", "--json", "--help"].includes(f)),
        ),
        async (badFlag) => {
          const res = await okfh("init", "/tmp/unused", "--name", "X", "--agents", "none", badFlag);
          expect(res.exitCode).toBe(1);
          expect(res.stdout).toBe("");
          expect(res.error).toMatchObject({
            ok: false,
            command: "init",
            error: { code: "commander.unknownOption" },
          });
        },
      ),
      { numRuns: 25 },
    );

    // Two-word command errors preserve `<group> <action>` when failing on missing options or unknown flags
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          ["source", "add"],
          ["source", "list"],
          ["source", "reconcile"],
          ["ingest", "plan"],
          ["agent", "install"],
          ["bootstrap", "status"],
          ["bootstrap", "install"],
        ),
        fc.stringMatching(/^--bad-[a-z]{1,8}$/),
        async ([group, action], unknownFlag) => {
          const argv = ["node", "okfh", group, action, unknownFlag, "--json"];
          expect(commandFromArgv(argv)).toBe(`${group} ${action}`);
          const res = await okfh(group, action, unknownFlag);
          expect(res.exitCode).toBe(1);
          expect(res.stdout).toBe("");
          expect(res.error).toMatchObject({
            ok: false,
            command: `${group} ${action}`,
            error: { code: "commander.unknownOption" },
          });
        },
      ),
      { numRuns: 28 },
    );
  });

  it("[f501232, df04397] never implies sealed currency when currency verdict is absent or unsealed", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("ready", "needs_attention", "blocked", undefined),
        fc.oneof(
          fc.constant(undefined),
          fc.record({
            sealed: fc.boolean(),
            promotedSources: fc.nat({ max: 10 }),
            dangling: fc.array(
              fc.record({
                original: fc.constantFrom("a.md", "b.md"),
                priorSourceId: fc.constant("src_20260401_0001"),
                revisionSourceId: fc.constant("src_20260401_0002"),
                promotedBy: fc.constant(["wiki/references/a.md"]),
              }),
              { maxLength: 2 },
            ),
            diagnostics: fc.array(
              fc.record({
                code: fc.constantFrom("SOURCE_MISSING", "MANIFEST_INVALID"),
                severity: fc.constant("error" as const),
                message: fc.constant("bad"),
              }),
              { maxLength: 2 },
            ),
          }),
        ),
        (status, currency) => {
          const env: JsonEnvelope = {
            ok: status !== "blocked",
            command: "check",
            workspace: "/tmp/ws",
            data: {
              ...(status === undefined ? {} : { status }),
              okfVersion: "0.1",
              ...(currency === undefined ? {} : { currency }),
            },
            warnings: [],
            next: [],
          };
          const rendered = humanCheck(env);
          if (currency === undefined) {
            expect(rendered).toContain("Currency: no currency verdict");
          } else if (!currency.sealed) {
            expect(rendered).toContain("Currency: not sealed (");
          } else if (currency.promotedSources === 0) {
            expect(rendered).toContain("Currency: no promoted sources to reconcile");
          } else {
            expect(rendered).toContain("Currency: sealed");
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("[CE-12, d7a9e70, a09d212, c9717d1, CE-14] enforces blank judgment/note errors, nested init rejection, init rollback, dirty restore refusal, and bidirectional restore history", async () => {
    const root = await makeTempDir("okfh-cli-prop-");
    const ws = path.join(root, "ws");
    const init = await okfh("init", ws, "--name", "CLI Prop", "--agents", "none");
    expect(init.exitCode).toBe(0);
    expect(scrubOpaqueTokens(init.stdout)).not.toMatch(NO_SUBSTRATE_ALL);
    expect(scrubOpaqueTokens(init.stderr)).not.toMatch(NO_SUBSTRATE_ALL);

    // Seed a suspected revision edge so `source reconcile` reaches note validation
    const revInput = path.join(root, "note.md");
    await writeFile(revInput, "# Note v1\n", "utf8");
    const src1 = await addSource(ws, revInput);
    await writeFile(revInput, "# Note v2\n", "utf8");
    const src2 = await addSource(ws, revInput);

    // CE-12: arbitrary whitespace --judgment and --note return structured exit 1 errors
    const blankArb = fc.oneof(
      fc.constant(undefined),
      fc.array(fc.constantFrom(" ", "\t", "\n", "\r"), { maxLength: 8 }).map((xs) => xs.join("")),
    );
    await fc.assert(
      fc.asyncProperty(blankArb, async (blank) => {
        const cp = await okfh(
          "checkpoint",
          "--workspace",
          ws,
          ...(blank === undefined ? [] : ["--judgment", blank]),
        );
        expect(cp.exitCode).toBe(1);
        expect(cp.stdout).toBe("");
        expect(cp.error.error.code).toBe("JUDGMENT_REQUIRED");
        expect(scrubOpaqueTokens(cp.stderr)).not.toMatch(NO_SUBSTRATE_WORDS);
        expect(scrubOpaqueTokens(cp.stderr)).not.toMatch(NO_SUBSTRATE_ALL);

        const rec = await okfh(
          "source",
          "reconcile",
          src1.id,
          src2.id,
          "--workspace",
          ws,
          ...(blank === undefined ? [] : ["--note", blank]),
        );
        expect(rec.exitCode).toBe(1);
        expect(rec.stdout).toBe("");
        expect(rec.error.error.code).toBe("RECONCILIATION_NOTE_REQUIRED");
        expect(scrubOpaqueTokens(rec.stderr)).not.toMatch(NO_SUBSTRATE_WORDS);
        expect(scrubOpaqueTokens(rec.stderr)).not.toMatch(NO_SUBSTRATE_ALL);
      }),
      { numRuns: 10 },
    );

    // a09d212: arbitrary nested paths inside an initialized workspace must fail with INIT_NESTED_WORKSPACE
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z][a-z0-9_-]{0,6}$/), { minLength: 1, maxLength: 3 }),
        async (subParts) => {
          const nested = path.join(ws, ...subParts);
          let stderr = "";
          const code = await runCli(
            ["node", "okfh", "init", nested, "--name", "Nested", "--agents", "none", "--json"],
            {
              writeOut: () => {},
              writeErr: (c) => {
                stderr += c;
              },
            },
          );
          expect(code).toBe(1);
          expect(JSON.parse(stderr).error.code).toBe("INIT_NESTED_WORKSPACE");
        },
      ),
      { numRuns: 10 },
    );

    // d7a9e70: failed init rolls back target cleanly (removes newly created dir, restores pre-existing empty dir)
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.stringMatching(/^[a-z][a-z0-9-]{1,8}$/),
        async (preExist, dirName) => {
          const target = path.join(
            root,
            `rb-${preExist ? "ex" : "new"}-${dirName}-${Math.random().toString(36).slice(2, 6)}`,
          );
          if (preExist) await mkdir(target, { recursive: true });
          const spy = vi
            .spyOn(core, "initializeRecovery")
            .mockRejectedValueOnce(
              new core.RecoveryError("Workspace recovery is unavailable.", "RECOVERY_UNAVAILABLE"),
            );
          try {
            const failed = await okfh("init", target, "--name", "Rollback", "--agents", "none");
            expect(failed.exitCode).toBe(4);
            expect(failed.stdout).toBe("");
            expect(failed.error.error.code).toBe("RECOVERY_UNAVAILABLE");
            expect(scrubOpaqueTokens(failed.stderr)).not.toMatch(NO_SUBSTRATE_ALL);
            if (preExist) {
              expect(await readdir(target)).toEqual([]);
            } else {
              await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
            }
          } finally {
            spy.mockRestore();
          }
        },
      ),
      { numRuns: 6 },
    );

    // CE-14 & d7a9e70: dirty-tree restore refusal + bidirectional restore preserves full history without substrate leaks
    const topicPath = path.join(ws, "wiki/topics/evolution.md");
    const writeTopic = (body: string) =>
      writeFile(
        topicPath,
        `---\ntype: Topic\ntitle: Evolution\ndescription: State.\n---\n\n# Overview\n\n${body}\n`,
        "utf8",
      );
    await writeTopic("state-alpha");
    const cp1 = await okfh("checkpoint", "--workspace", ws, "--judgment", "Save alpha state");
    expect(cp1.exitCode).toBe(0);
    expect(scrubOpaqueTokens(cp1.stdout)).not.toMatch(NO_SUBSTRATE_ALL);
    const id1 = cp1.result.data.completion.id as string;

    await writeTopic("state-beta-dirty");
    const dirtyRestore = await okfh("restore", id1, "--workspace", ws);
    expect(dirtyRestore.exitCode).toBe(1);
    expect(dirtyRestore.stdout).toBe("");
    expect(dirtyRestore.error.error.code).toBe("WORKSPACE_NOT_SEALED");
    expect(scrubOpaqueTokens(dirtyRestore.stderr)).not.toMatch(NO_SUBSTRATE_ALL);

    const cp2 = await okfh("checkpoint", "--workspace", ws, "--judgment", "Save beta state");
    expect(cp2.exitCode).toBe(0);
    const id2 = cp2.result.data.completion.id as string;

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom([id1, "state-alpha"] as const, [id2, "state-beta-dirty"] as const),
          {
            minLength: 2,
            maxLength: 3,
          },
        ),
        async (targets) => {
          const prevHist = await okfh("history", "--workspace", ws);
          expect(prevHist.exitCode).toBe(0);
          let seenIds = new Set<string>(
            (prevHist.result.data.completions as Array<{ id: string }>).map((c) => c.id),
          );
          for (const [targetId, expectedBody] of targets) {
            const restored = await okfh("restore", targetId, "--workspace", ws);
            expect(restored.exitCode).toBe(0);
            expect(scrubOpaqueTokens(restored.stdout)).not.toMatch(NO_SUBSTRATE_ALL);
            expect(scrubOpaqueTokens(restored.stderr)).not.toMatch(NO_SUBSTRATE_ALL);
            expect(await readFile(topicPath, "utf8")).toContain(expectedBody);
            const hist = await okfh("history", "--workspace", ws);
            expect(hist.exitCode).toBe(0);
            expect(scrubOpaqueTokens(hist.stdout)).not.toMatch(NO_SUBSTRATE_ALL);
            const curIds = new Set<string>(
              (hist.result.data.completions as Array<{ id: string }>).map((c) => c.id),
            );
            for (const oldId of seenIds) expect(curIds.has(oldId)).toBe(true);
            expect(curIds.has(id1)).toBe(true);
            expect(curIds.has(id2)).toBe(true);
            seenIds = curIds;
          }
        },
      ),
      { numRuns: 3 },
    );
  });

  it("[5a37e1b] produces identical next[0] recommendations for status and check across all workspace states", async () => {
    const root = await makeTempDir("okfh-next-prop-");
    const emptyDir = path.join(root, "uninit");
    await mkdir(emptyDir, { recursive: true });
    const stUninit = await okfh("status", "--workspace", emptyDir);
    const ckUninit = await okfh("check", "--workspace", emptyDir);
    expect(stUninit.result.next[0]).toBe(ckUninit.error.next[0]);

    type StateKind =
      | "blocked"
      | "needs_attention"
      | "no_sources"
      | "url_only"
      | "file_no_concepts"
      | "ready_with_concept";
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<StateKind>(
          "blocked",
          "needs_attention",
          "no_sources",
          "url_only",
          "file_no_concepts",
          "ready_with_concept",
        ),
        fc.stringMatching(/^[a-z]{3,8}$/),
        async (kind, token) => {
          const ws = path.join(
            root,
            `ws-${kind}-${token}-${Math.random().toString(36).slice(2, 6)}`,
          );
          await core.initWorkspace({ workspaceRoot: ws, name: `WS ${token}` });
          if (kind === "blocked") {
            await writeFile(path.join(ws, "wiki/topics/bad.md"), "no frontmatter at all\n", "utf8");
          } else if (kind === "needs_attention") {
            await writeFile(
              path.join(ws, "wiki/topics/broken.md"),
              "---\ntype: Topic\ntitle: Broken\ndescription: Broken link.\n---\n\nSee [Missing](/topics/nope.md).\n",
              "utf8",
            );
          } else if (kind === "url_only") {
            await addSource(ws, `https://example.com/${token}`);
          } else if (kind === "file_no_concepts" || kind === "ready_with_concept") {
            const srcFile = path.join(
              root,
              `${token}-${Math.random().toString(36).slice(2, 5)}.md`,
            );
            await writeFile(srcFile, `# Source ${token}\n`, "utf8");
            const added = await addSource(ws, srcFile);
            if (kind === "ready_with_concept") {
              await writeFile(
                path.join(ws, `wiki/references/${token}.md`),
                `---\ntype: Reference\ntitle: Ref ${token}\ndescription: Desc.\nresource: ${added.path}\nokfh:\n  source_id: ${added.id}\n---\n\n# Summary\n\nBody.\n`,
                "utf8",
              );
              await writeFile(
                path.join(ws, "wiki/index.md"),
                `# Wiki Index\n\n- [Ref ${token}](/references/${token}.md)\n`,
                "utf8",
              );
            }
          }
          const [st, ck] = await Promise.all([
            okfh("status", "--workspace", ws),
            okfh("check", "--workspace", ws),
          ]);
          expect(st.result.next[0]).toBe(ck.result.next[0]);
          if (kind === "blocked") expect(st.result.next[0]).toContain("fix OKF conformance");
          else if (kind === "needs_attention")
            expect(st.result.next[0]).toContain("handle the check findings");
          else if (kind === "no_sources")
            expect(st.result.next[0]).toContain("add one local source file");
          else if (kind === "url_only")
            expect(st.result.next[0]).toContain("URL sources are pointers only");
          else if (kind === "file_no_concepts")
            expect(st.result.next[0]).toContain("update the wiki with citations");
          else
            expect(st.result.next[0]).toContain(
              "answer these questions from synthesized wiki evidence",
            );
        },
      ),
      { numRuns: 12 },
    );
  });

  it("[a7a430c, 00debe6] derives doctor adapter completeness from renderAgentAdapter and preserves exact workspace paths in adoptCommand.args", async () => {
    const root = await makeTempDir("okfh-doc-prop-");
    const mockRunner: pack.ProbeRunner = async () => ({
      stdout: "v1.0.0",
      stderr: "",
      exitCode: 0,
    });
    const mockBoot = async ({
      agent,
    }: {
      agent: pack.BootstrapAgent;
    }): Promise<pack.BootstrapStatus> => ({
      agent,
      skillName: "okf-harness",
      targetDirectory: path.join(root, ".agents"),
      skillDirectory: path.join(root, ".agents/skills/okf-harness"),
      skillPath: path.join(root, ".agents/skills/okf-harness/SKILL.md"),
      state: "missing",
      expectedVersion: "0.0.0",
      managed: false,
      detection: {
        agent,
        label: agent === "claude" ? "Claude Code" : "Codex",
        detected: false,
        executable: { command: agent, detected: false },
        userStateDirectory: { path: path.join(root, `.${agent}`), detected: false },
      },
      next: [],
    });

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<pack.AgentAdapter>("claude", "codex"),
        fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
        fc.stringMatching(/^[A-Za-z0-9 '&()_-]{1,16}$/).filter((s) => s.trim().length > 0),
        async (adapter, mask, dirSuffix) => {
          const ws = path.join(
            root,
            `ws ${dirSuffix.trim()} ${Math.random().toString(36).slice(2, 6)}`,
          );
          await core.initWorkspace({ workspaceRoot: ws, name: "Doc Prop" });
          await pack.installAgentAdapters({ workspaceRoot: ws, adapter });
          await removeRuntimePin(ws);

          const rendered = pack.renderAgentAdapter({ adapter });
          const deleted: string[] = [];
          for (let i = 0; i < rendered.files.length; i += 1) {
            const file = rendered.files[i];
            if (file && mask[i % mask.length]) {
              deleted.push(file.path);
              await rm(path.join(ws, file.path), { force: true });
            }
          }

          const res = await runDoctor({
            workspaceRoot: ws,
            env: { PATH: "" },
            runExecutable: mockRunner,
            readBootstrapStatus: mockBoot,
          });
          const adapterCheck = res.checks.find((c) => c.id === `workspace-adapter-${adapter}`);
          expect(adapterCheck).toBeDefined();
          if (deleted.length === 0) {
            expect(adapterCheck?.status).toBe("pass");
          } else {
            expect(adapterCheck?.status).toBe("warn");
            expect((adapterCheck?.details?.missingFiles as string[]).sort()).toEqual(
              deleted.sort(),
            );
          }

          const pinCheck = res.checks.find((c) => c.id === "workspace-runtime-pin");
          expect(pinCheck?.status).toBe("warn");
          const adopt = pinCheck?.details?.adoptCommand as { command: string; args: string[] };
          expect(adopt.command).toBe("npx");
          const wsFlagIdx = adopt.args.indexOf("--workspace");
          expect(wsFlagIdx).toBeGreaterThan(-1);
          expect(adopt.args[wsFlagIdx + 1]).toBe(path.resolve(ws));
        },
      ),
      { numRuns: 10 },
    );
  });

  it("[b35a2f4, 5828815, c1281ca, 4910fef] splits real PATH delimiters by platform, escapes refresh commands, and validates openGraphReport", async () => {
    const cacheDir = path.join(process.cwd(), "node_modules", ".cache");
    await mkdir(cacheDir, { recursive: true });
    const root = await makeTempDir(path.join(cacheDir, "okfh-path-prop-"));
    const decoy1 = path.relative(process.cwd(), path.join(root, "decoy1"));
    const decoy2 = path.relative(process.cwd(), path.join(root, "decoy2"));
    const realBin = path.relative(process.cwd(), path.join(root, "real-bin"));
    await mkdir(decoy1, { recursive: true });
    await mkdir(decoy2, { recursive: true });
    await writeFakeExecutable(realBin, "claude");
    await writeFakeExecutable(realBin, "codex");

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("claude" as const, "codex" as const),
        fc.constantFrom("darwin", "linux", "win32"),
        fc.constantFrom("/bin/zsh", "pwsh.exe", "cmd.exe", ""),
        fc.stringMatching(/^[A-Za-z0-9 _'"%!()-]{1,24}$/),
        fc.boolean(),
        async (agentClient, runtimePlatform, shellEnv, leaf, useCorrectDelimiter) => {
          const workspaceRoot =
            runtimePlatform === "win32" ? `C:\\Users\\Test\\${leaf}` : `/Users/test/${leaf}`;
          const correctSep = runtimePlatform === "win32" ? ";" : ":";
          const wrongSep = runtimePlatform === "win32" ? ":" : ";";
          const pathVal = useCorrectDelimiter
            ? [decoy1, realBin, decoy2].join(correctSep)
            : [decoy1, realBin].join(wrongSep);
          const hint = await createWorkspaceRefreshHint({
            agentClient,
            workspaceRoot,
            runtimePlatform,
            env: { SHELL: shellEnv, PATH: pathVal },
          });
          if (!useCorrectDelimiter) {
            expect(hint.commands).toBeUndefined();
            expect(hint.message).toContain("not found on PATH");
          } else if (
            runtimePlatform === "win32" &&
            !/\b(?:pwsh|powershell|cmd)(?:\.exe)?\b/i.test(shellEnv)
          ) {
            expect(hint.commands).toBeUndefined();
          } else if (
            runtimePlatform === "win32" &&
            shellEnv === "cmd.exe" &&
            /[%!]/.test(workspaceRoot)
          ) {
            expect(hint.commands).toBeUndefined();
          } else {
            expect(hint.commands).toHaveLength(2);
            expect(hint.commands?.[1]).toBe(agentClient);
          }
        },
      ),
      { numRuns: 60 },
    );

    // 4910fef: openGraphReport passes arbitrary paths verbatim and rejects unsupported platforms
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("darwin", "linux", "win32"),
        fc.stringMatching(/^[A-Za-z0-9 _'&()./\\-]{1,32}$/),
        async (plat, htmlPath) => {
          const seen: Array<[string, string[]]> = [];
          await openGraphReport(htmlPath, {
            runtimePlatform: plat,
            runExecutable: async (e, a) => {
              seen.push([e, a]);
            },
          });
          const expectedExe =
            plat === "darwin" ? "open" : plat === "win32" ? "cmd.exe" : "xdg-open";
          expect(seen).toEqual([
            [
              expectedExe,
              plat === "win32" ? ["/d", "/s", "/c", "start", "", htmlPath] : [htmlPath],
            ],
          ]);
        },
      ),
      { numRuns: 50 },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constantFrom("freebsd", "aix", "sunos", "openbsd"),
          fc
            .stringMatching(/^[a-z0-9]{2,10}$/)
            .filter((p) => !["darwin", "linux", "win32"].includes(p)),
        ),
        fc.stringMatching(/^\/[a-z0-9/_-]{1,20}\.html$/),
        async (unsupportedPlat, htmlPath) => {
          await expect(
            openGraphReport(htmlPath, {
              runtimePlatform: unsupportedPlat,
              runExecutable: async () => {},
            }),
          ).rejects.toSatisfy(
            (e: unknown) =>
              e instanceof GraphOpenError &&
              e.code === "GRAPH_OPEN_FAILED" &&
              e.details.nodePlatform === unsupportedPlat &&
              e.details.htmlPath === htmlPath,
          );
        },
      ),
      { numRuns: 30 },
    );
  });
});
