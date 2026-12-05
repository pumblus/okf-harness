import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  commandErrorDetails,
  commandExitCode,
  commandStderr,
  commandStdout,
  detectGlobalPackageVersion,
  detectShadowingGlobalInstalls,
  findExecutable,
  type NativeIntegrationId,
  nativeIntegrationProfile,
  nodeErrorCode,
  type ProbeRunner,
  probeCommands,
  shouldUseWindowsShell,
  verifyNativeIntegration,
  windowsShellInvocation,
} from "../src/index.js";

async function fakeBin(files: Record<string, string>): Promise<string> {
  const bin = await mkdtemp(path.join(tmpdir(), "okfh-probe-bin-"));
  onTestFinished(() => rm(bin, { force: true, recursive: true }));
  for (const [name, contents] of Object.entries(files)) {
    await writeFile(path.join(bin, name), contents, "utf8");
    await chmod(path.join(bin, name), 0o755);
  }
  return bin;
}

const okProbes = (stdout: string[]) => stdout.map((s) => ({ stdout: s, exitCode: 0 }));

const fixtures: Record<
  NativeIntegrationId,
  { verified: string[]; absent: string[]; malformed: string[] }
> = {
  claude: {
    verified: [
      JSON.stringify([{ name: "okf-harness", source: "github", repo: "pumblus/okf-harness" }]),
      JSON.stringify([{ id: "okf-harness@okf-harness", version: "0.8.1", enabled: true }]),
    ],
    absent: ["[]", "[]"],
    malformed: ["not json", "[]"],
  },
  codex: {
    verified: [
      JSON.stringify({
        installed: [
          {
            pluginId: "okf-harness@okf-harness",
            marketplaceName: "okf-harness",
            installed: true,
            enabled: true,
            marketplaceSource: {
              sourceType: "git",
              source: "https://github.com/pumblus/okf-harness.git",
            },
          },
        ],
      }),
    ],
    absent: [JSON.stringify({ installed: [] })],
    malformed: [JSON.stringify({ plugins: [] })],
  },
  opencode: {
    verified: [
      JSON.stringify({
        plugin: ["@pumblus/okf-harness"],
        plugin_origins: [{ spec: "@pumblus/okf-harness", scope: "global" }],
      }),
    ],
    absent: [JSON.stringify({ plugin: [] })],
    malformed: [JSON.stringify({ plugin: "@pumblus/okf-harness" })],
  },
  pi: {
    verified: [
      "User packages:\n  npm:@pumblus/okf-harness\n    C:\\Users\\test\\.pi\\agent\\npm\\okf\\node_modules\\@pumblus\\okf-harness",
    ],
    absent: ["No packages installed.\n"],
    malformed: ["Packages may exist somewhere.\n"],
  },
  hermes: {
    verified: [
      JSON.stringify({
        skills: [{ identifier: "pumblus/okf-harness/okf-harness" }],
        taps: [{ repo: "pumblus/okf-harness" }],
      }),
      JSON.stringify([{ name: "okf-harness", identifier: "pumblus/okf-harness/okf-harness" }]),
    ],
    absent: [JSON.stringify({ skills: [], taps: [] }), "[]"],
    malformed: [JSON.stringify({ skills: [] }), "[]"],
  },
  openclaw: {
    verified: [
      JSON.stringify({
        name: "okf-harness",
        source: "openclaw-managed",
        clawhub: { status: "linked", valid: true, ownerHandle: "pumblus", slug: "okf-harness" },
      }),
    ],
    absent: [JSON.stringify({ error: "not found" })],
    malformed: [JSON.stringify({ name: "okf-harness", source: "openclaw-managed" })],
  },
};

describe("host probe & native integration verification", () => {
  it("resolves executables across PATH, PATHEXT, permissions, directories, and accept filters", async () => {
    const b1 = await fakeBin({ claude: "#!/bin/sh\nexit 0\n" });
    const b2 = await fakeBin({ claude: "#!/bin/sh\nexit 0\n", "codex.CMD": "@exit /b 0\r\n" });
    await mkdir(path.join(b1, "dir-cmd"));
    expect(await findExecutable("claude", { PATH: `${b1}${path.delimiter}${b2}` })).toBe(
      path.join(b1, "claude"),
    );
    expect(await findExecutable("missing", { PATH: b1 })).toBeUndefined();
    expect(await findExecutable("claude", {})).toBeUndefined();
    expect(await findExecutable("dir-cmd", { PATH: b1 })).toBeUndefined();
    expect((await findExecutable("codex", { PATH: b2, PATHEXT: ".CMD" }))?.toLowerCase()).toBe(
      path.join(b2, "codex.cmd").toLowerCase(),
    );
    expect(await findExecutable("claude", { PATH: b1 }, () => false)).toBeUndefined();
    if (process.platform !== "win32") {
      await chmod(path.join(b1, "claude"), 0o644);
      expect(await findExecutable("claude", { PATH: b1 })).toBeUndefined();
    }
  });

  it("handles probeCommands sequencing, thrown errors, Windows shells, and shadowing installs", async () => {
    const cmds = [
      { command: "claude", args: ["a"] },
      { command: "codex", args: ["b"] },
    ];
    const seen: string[] = [];
    expect(
      await probeCommands(
        cmds,
        async (c) => {
          seen.push(c);
          return { stdout: "ok", stderr: "" };
        },
        { onProbe: (c) => seen.push(`probe:${c.command}`) },
      ),
    ).toEqual([
      { stdout: "ok", exitCode: 0 },
      { stdout: "ok", exitCode: 0 },
    ]);
    expect(seen).toEqual(["probe:claude", "claude", "probe:codex", "codex"]);

    expect(
      await probeCommands(cmds, async () => ({ stdout: "", stderr: "", exitCode: 3 })),
    ).toEqual([{ stdout: "", exitCode: 3 }]);
    expect(
      await probeCommands(cmds, async () => {
        throw Object.assign(new Error("boom"), { code: 12, stdout: "partial" });
      }),
    ).toEqual([{ stdout: "", exitCode: 12 }]);
    expect(
      await probeCommands(cmds, async () => {
        throw new Error("boom");
      }),
    ).toEqual([{ stdout: "" }]);

    expect(shouldUseWindowsShell("win32", "git")).toBe(true);
    expect(shouldUseWindowsShell("win32", "claude")).toBe(false);
    expect(shouldUseWindowsShell("darwin", "git")).toBe(false);
    expect(windowsShellInvocation("claude", "C:\\tools\\claude.cmd", "win32")).toEqual({
      command: "claude.cmd",
      cwd: "C:\\tools",
      shell: true,
    });

    const bin = await fakeBin({ okfh: "#!/bin/sh\nexit 0\n" });
    const npmRun: ProbeRunner = async () => ({
      stdout: JSON.stringify({ dependencies: { "@pumblus/okf-harness": { version: "0.6.0" } } }),
      stderr: "",
    });
    expect(await detectGlobalPackageVersion("@pumblus/okf-harness", { runCommand: npmRun })).toBe(
      "0.6.0",
    );
    expect(
      await detectShadowingGlobalInstalls({
        env: { PATH: bin },
        runCommand: npmRun,
        runtimePlatform: "darwin",
      }),
    ).toHaveLength(2);

    const err = Object.assign(new Error("failed"), {
      exitCode: 5,
      code: "EFAIL",
      stdout: "out",
      stderr: "err",
    });
    expect([
      commandExitCode(err),
      nodeErrorCode(err),
      commandStdout(err),
      commandStderr(err),
      commandErrorDetails(err),
    ]).toEqual([5, "EFAIL", "out", "err", "failed\nout\nerr"]);
  });

  it.each(
    Object.keys(fixtures) as NativeIntegrationId[],
  )("verifies %s canonical, absent, malformed, and failed probe states", (id) => {
    const { verification } = nativeIntegrationProfile(id);
    expect(verifyNativeIntegration(verification, okProbes(fixtures[id].verified))).toMatchObject({
      outcome: "verified",
      reason: "integration-verified",
    });
    expect(verifyNativeIntegration(verification, okProbes(fixtures[id].absent))).toMatchObject({
      outcome: "failed",
      reason: "integration-not-installed",
    });
    expect(verifyNativeIntegration(verification, okProbes(fixtures[id].malformed))).toMatchObject({
      outcome: "unavailable",
      reason: "probe-output-incompatible",
    });
    expect(
      verifyNativeIntegration(verification, [{ stdout: "secret", exitCode: 23 }]),
    ).toMatchObject({
      outcome: "unavailable",
      reason: "probe-command-failed",
      exitCode: 23,
    });
  });

  it("enforces host-specific identity, disabled, error, and scope edge cases", () => {
    const claude = nativeIntegrationProfile("claude").verification;
    expect(
      verifyNativeIntegration(
        claude,
        okProbes([
          fixtures.claude.verified[0] as string,
          JSON.stringify([{ id: "okf-harness@okf-harness", enabled: true, errors: ["err"] }]),
        ]),
      ),
    ).toMatchObject({ outcome: "failed", reason: "integration-errors-reported" });
    expect(
      verifyNativeIntegration(
        claude,
        okProbes([
          fixtures.claude.verified[0] as string,
          JSON.stringify([{ id: "okf-harness@okf-harness", enabled: false }]),
        ]),
      ),
    ).toMatchObject({ outcome: "failed", reason: "integration-disabled" });

    const codex = nativeIntegrationProfile("codex").verification;
    expect(
      verifyNativeIntegration(
        codex,
        okProbes([
          JSON.stringify({
            installed: [
              {
                pluginId: "okf-harness@okf-harness",
                marketplaceName: "okf-harness",
                installed: true,
                enabled: true,
                marketplaceSource: { sourceType: "local", source: "pumblus/okf-harness" },
              },
            ],
          }),
        ]),
      ),
    ).toMatchObject({ outcome: "failed", reason: "integration-identity-mismatch" });

    const opencode = nativeIntegrationProfile("opencode").verification;
    expect(
      verifyNativeIntegration(
        opencode,
        okProbes([
          JSON.stringify({
            plugin: ["@pumblus/okf-harness"],
            plugin_origins: [{ spec: "@pumblus/okf-harness", scope: "local" }],
          }),
        ]),
      ),
    ).toMatchObject({ outcome: "failed", reason: "integration-identity-mismatch" });

    const pi = nativeIntegrationProfile("pi").verification;
    expect(
      verifyNativeIntegration(
        pi,
        okProbes([
          "User packages:\n  npm:@pumblus/okf-harness (filtered)\n    /home/test/.pi/node_modules/@pumblus/okf-harness/",
        ]),
      ),
    ).toMatchObject({ outcome: "verified" });
  });
});
