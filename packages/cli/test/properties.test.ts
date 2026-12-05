import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { humanCheck, type JsonEnvelope, runCli } from "../src/index.js";
import {
  CliProgram,
  CliUsageError,
  commandFromArgv,
  createWorkspaceRefreshHint,
  openGraphReport,
  parseIntegerOption,
} from "../src/router.js";
import { makeTempDir, NO_SUBSTRATE_WORDS, okfh } from "./helpers.js";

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

  it("[CE-13] resolves command names accurately regardless of leading global flags or -- dash-dash", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-zA-Z0-9_/.-]{1,16}$/),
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

  it("[CE-12, d7a9e70, a09d212, c9717d1] enforces structured errors on blank judgments, nested init, and substrate-free envelopes", async () => {
    const root = await makeTempDir(`${path.resolve("/tmp")}/okfh-cli-prop-`);
    const ws = path.join(root, "ws");
    const init = await okfh("init", ws, "--name", "CLI Prop", "--agents", "none");
    expect(init.exitCode).toBe(0);
    expect(JSON.stringify(init.result)).not.toMatch(NO_SUBSTRATE_WORDS);

    // CE-12: omitted or whitespace-only --judgment must return JUDGMENT_REQUIRED (exit 1), never UNKNOWN (exit 5)
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(undefined, "", "   ", "\t\n"), async (blankJudgment) => {
        const res = await okfh(
          "checkpoint",
          "--workspace",
          ws,
          ...(blankJudgment === undefined ? [] : ["--judgment", blankJudgment]),
        );
        expect(res.exitCode).toBe(1);
        expect(res.stdout).toBe("");
        expect(res.error.error.code).toBe("JUDGMENT_REQUIRED");
        expect(res.stderr).not.toMatch(NO_SUBSTRATE_WORDS);
      }),
      { numRuns: 8 },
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
            { writeOut: () => {}, writeErr: (c) => (stderr += c) },
          );
          expect(code).toBe(1);
          expect(JSON.parse(stderr).error.code).toBe("INIT_NESTED_WORKSPACE");
        },
      ),
      { numRuns: 10 },
    );
  });

  it("[5828815, c1281ca] escapes refresh hint shell commands safely across POSIX, PowerShell, and cmd.exe", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("claude" as const, "codex" as const),
        fc.constantFrom("darwin", "linux", "win32"),
        fc.constantFrom("/bin/zsh", "pwsh.exe", "cmd.exe", ""),
        fc.stringMatching(/^[A-Za-z0-9 _'"%!()-]{1,24}$/),
        async (agentClient, runtimePlatform, shellEnv, leaf) => {
          const workspaceRoot =
            runtimePlatform === "win32" ? `C:\\Users\\Test\\${leaf}` : `/Users/test/${leaf}`;
          const hint = await createWorkspaceRefreshHint({
            agentClient,
            workspaceRoot,
            runtimePlatform,
            env: { SHELL: shellEnv, PATH: "/usr/bin" },
            executableOnPath: async () => true,
          });
          if (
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
      { numRuns: 80 },
    );

    for (const [plat, exe] of [
      ["darwin", "open"],
      ["linux", "xdg-open"],
      ["win32", "cmd.exe"],
    ] as const) {
      const seen: Array<[string, string[]]> = [];
      await openGraphReport("/tmp/graph.html", {
        runtimePlatform: plat,
        runExecutable: async (e, a) => {
          seen.push([e, a]);
        },
      });
      expect(seen[0]?.[0]).toBe(exe);
    }
  });
});
