import path from "node:path";
import { describe, expect, it } from "vitest";
import { humanCheck, registerWorkspaceCommands } from "../src/index.js";
import {
  type CliIo,
  Command,
  type CommandDeclaration,
  createWorkspaceRefreshHint,
  defineCommand,
  type GraphOpenError,
  type GraphOpenRunner,
  handleCliError,
  type JsonEnvelope,
  openGraphReport,
  parseIntegerOption,
  writeResult,
} from "../src/router.js";
import { makeTempDir } from "./helpers.js";

const fakeDeclaration: CommandDeclaration = {
  command: "fake <topic>",
  description: "Fake command exercising the defineCommand envelope lifecycle.",
  options: [{ flags: "--limit <number>", description: "max results", parse: parseIntegerOption }],
  run: async (args, options, workspaceRoot) => ({
    data: { topic: args[0], limit: options.limit, resolved: workspaceRoot },
    warnings: [{ code: "FAKE_NOTE", message: "fake warning" }],
    next: ["Run okfh fake <topic> --json again."],
  }),
  human: (env) => `Fake result for ${(env.data as { topic: string }).topic}\n`,
};

async function runDeclared(decl: CommandDeclaration, argv: string[]) {
  const program = new Command().exitOverride();
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  const io: CliIo = {
    writeOut: (c) => {
      stdout += c;
    },
    writeErr: (c) => {
      stderr += c;
    },
  };
  defineCommand(
    program,
    io,
    (code) => {
      exitCode = code;
    },
    decl,
  );
  try {
    await program.parseAsync(["node", "okfh", ...argv]);
    return { exitCode, stdout, stderr, rejection: undefined };
  } catch (rejection) {
    return { exitCode, stdout, stderr, rejection };
  }
}

describe("CLI router, defineCommand lifecycle, human renderers, refresh hints, and graph opener", () => {
  it("handles JSON/human success, error envelopes, errorNext overrides, and unexpected throws", async () => {
    const ws = await makeTempDir("define-cmd-");
    const okJson = await runDeclared(fakeDeclaration, [
      "fake",
      "magnets",
      "--workspace",
      ws,
      "--limit",
      "3",
      "--json",
    ]);
    expect(okJson).toMatchObject({ exitCode: 0, stderr: "", rejection: undefined });
    expect(JSON.parse(okJson.stdout)).toEqual({
      ok: true,
      command: "fake",
      workspace: path.resolve(ws),
      data: { topic: "magnets", limit: 3, resolved: path.resolve(ws) },
      warnings: [{ code: "FAKE_NOTE", message: "fake warning" }],
      next: ["Run okfh fake <topic> --json again."],
    });

    const okHuman = await runDeclared(fakeDeclaration, ["fake", "magnets", "--workspace", ws]);
    expect(okHuman).toMatchObject({ exitCode: 0, stdout: "Fake result for magnets\n", stderr: "" });

    const err = Object.assign(new Error("workspace exploded"), { code: "WORKSPACE_EXPLODED" });
    const failRun = async () => {
      throw err;
    };
    const errJson = await runDeclared({ ...fakeDeclaration, run: failRun }, [
      "fake",
      "magnets",
      "--workspace",
      ws,
      "--json",
    ]);
    expect(errJson.exitCode).toBe(1);
    expect(JSON.parse(errJson.stderr)).toEqual({
      ok: false,
      command: "fake",
      workspace: path.resolve(ws),
      data: {},
      warnings: [],
      error: { code: "WORKSPACE_EXPLODED", message: "workspace exploded" },
      next: ["Check the workspace path and rerun okfh fake --json."],
    });

    const staticNext = await runDeclared(
      { ...fakeDeclaration, errorNext: ["Read the manual first."], run: failRun },
      ["fake", "magnets", "--workspace", ws, "--json"],
    );
    expect(JSON.parse(staticNext.stderr).next).toEqual(["Read the manual first."]);

    const fnNext = await runDeclared(
      {
        ...fakeDeclaration,
        errorNext: (e) => (e === err ? ["Open report."] : ["Fallback."]),
        run: failRun,
      },
      ["fake", "magnets", "--workspace", ws, "--json"],
    );
    expect(JSON.parse(fnNext.stderr).next).toEqual(["Open report."]);

    const errHuman = await runDeclared({ ...fakeDeclaration, run: failRun }, [
      "fake",
      "magnets",
      "--workspace",
      ws,
    ]);
    expect(errHuman).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr: "workspace exploded\nNext: Check the workspace path and rerun okfh fake --json.\n",
    });

    const rawBoom = new Error("unexpected boom");
    const rethrown = await runDeclared(
      {
        ...fakeDeclaration,
        run: async () => {
          throw rawBoom;
        },
      },
      ["fake", "magnets", "--workspace", ws],
    );
    expect(rethrown).toMatchObject({ rejection: rawBoom, exitCode: 0, stdout: "", stderr: "" });
    let topErr = "";
    expect(
      handleCliError(
        rawBoom,
        {
          writeOut: () => {},
          writeErr: (c) => {
            topErr += c;
          },
        },
        { command: "fake", json: true, capturedStderr: "" },
      ),
    ).toBe(5);
    expect(JSON.parse(topErr)).toMatchObject({
      ok: false,
      command: "unknown",
      error: { code: "UNKNOWN", message: "unexpected boom" },
    });
  });

  it("renders check currency states and dispatches writeResult fallbacks", () => {
    const checkEnv = (data: Record<string, unknown>): JsonEnvelope => ({
      ok: true,
      command: "check",
      data: {
        status: "ready",
        okfVersion: "0.1",
        okfConformance: { ok: true, findings: [] },
        harnessLint: { ok: true, findings: { high: [], medium: [], low: [] } },
        ...data,
      },
      warnings: [],
      next: [],
    });
    expect(
      humanCheck(
        checkEnv({ currency: { sealed: true, promotedSources: 1, dangling: [], diagnostics: [] } }),
      ),
    ).toContain("Currency: sealed");
    const zeroOut = humanCheck(
      checkEnv({ currency: { sealed: true, promotedSources: 0, dangling: [], diagnostics: [] } }),
    );
    expect(zeroOut).toContain("Currency: no promoted sources to reconcile");
    expect(zeroOut).not.toContain("Currency: sealed");
    expect(
      humanCheck(
        checkEnv({
          status: "needs_attention",
          currency: {
            sealed: false,
            promotedSources: 1,
            dangling: [],
            diagnostics: [{ code: "MANIFEST_INVALID", severity: "error", message: "broken" }],
          },
        }),
      ),
    ).toContain("Currency: not sealed (MANIFEST_INVALID)");
    expect(humanCheck(checkEnv({}))).toContain("Currency: no currency verdict");

    const writeThrough = (env: JsonEnvelope) => {
      let out = "";
      writeResult(
        {
          writeOut: (c) => {
            out += c;
          },
          writeErr: () => {},
        },
        env,
        false,
      );
      return out;
    };
    registerWorkspaceCommands(new Command(), { writeOut: () => {}, writeErr: () => {} }, () => {});
    expect(writeThrough(checkEnv({}))).toContain("Currency: no currency verdict");
    expect(
      writeThrough({ ok: true, command: "unregistered", data: {}, warnings: [], next: [] }),
    ).toBe("OK unregistered\n");
    expect(
      writeThrough({ ok: false, command: "unregistered", data: {}, warnings: [], next: [] }),
    ).toBe("FAILED unregistered\n");
  });

  it("formats shell-safe workspace refresh hints and cross-platform graph openers", async () => {
    for (const [agentClient, workspaceRoot, runtimePlatform, env, expected] of [
      ["claude", "/tmp/OKF Harness/研究", "linux", { PATH: "" }, undefined],
      [
        "codex",
        "/tmp/OKF Harness/研究",
        "linux",
        { PATH: "/bin" },
        ["cd '/tmp/OKF Harness/研究'", "codex"],
      ],
      [
        "claude",
        "C:\\Users\\Eric\\OKF Harness\\研究",
        "win32",
        { PATH: "C:\\bin", SHELL: "pwsh.exe" },
        ["Set-Location -LiteralPath 'C:\\Users\\Eric\\OKF Harness\\研究'", "claude"],
      ],
      [
        "codex",
        "C:\\Users\\Eric\\OKF Harness\\研究",
        "win32",
        { PATH: "C:\\bin", SHELL: "cmd.exe" },
        ['cd /d "C:\\Users\\Eric\\OKF Harness\\研究"', "codex"],
      ],
      [
        "codex",
        "C:\\Users\\Eric\\OKF",
        "win32",
        { PATH: "C:\\bin", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        undefined,
      ],
      [
        "codex",
        "C:\\Users\\Eric\\%USERPROFILE%!",
        "win32",
        { PATH: "C:\\bin", SHELL: "cmd.exe" },
        undefined,
      ],
    ] as const) {
      const hint = await createWorkspaceRefreshHint({
        agentClient,
        workspaceRoot,
        runtimePlatform,
        env,
        ...(env.PATH === "" ? {} : { executableOnPath: async () => true }),
      });
      expect(hint.commands).toEqual(expected);
    }

    const runs: Array<{ executable: string; args: string[] }> = [];
    const runner: GraphOpenRunner = async (executable, args) => {
      runs.push({ executable, args });
    };
    await openGraphReport("C:\\Users\\Eric\\OKF Harness\\graph.html", {
      runtimePlatform: "win32",
      runExecutable: runner,
    });
    expect(runs).toEqual([
      {
        executable: "cmd.exe",
        args: ["/d", "/s", "/c", "start", "", "C:\\Users\\Eric\\OKF Harness\\graph.html"],
      },
    ]);

    await expect(
      openGraphReport("/home/eric/OKF Harness/graph.html", {
        runtimePlatform: "linux",
        runExecutable: async () => {
          throw new Error("xdg-open missing");
        },
      }),
    ).rejects.toMatchObject({
      code: "GRAPH_OPEN_FAILED",
      details: {
        nodePlatform: "linux",
        htmlPath: "/home/eric/OKF Harness/graph.html",
        executable: "xdg-open",
      },
    } satisfies Partial<GraphOpenError>);
  });
});
