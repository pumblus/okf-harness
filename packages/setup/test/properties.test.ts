import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type NativeIntegrationId,
  nativeIntegrationProfile,
  supportedNativeIntegrationProfiles,
} from "@okf-harness/agent-pack";
import { initWorkspace } from "@okf-harness/core";
import fc from "fast-check";
import { describe, expect, it, onTestFinished } from "vitest";
import { runSetup } from "../src/index.js";

const ALL_IDS = supportedNativeIntegrationProfiles.map((p) => p.id);

async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "okfh-setup-prop-"));
  onTestFinished(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

function probeStdoutFor(
  id: NativeIntegrationId,
  argsJoined: string,
  outcome: "verified" | "failed" | "unavailable",
  secretToken: string,
): { stdout: string; stderr: string; exitCode: number } {
  if (outcome === "unavailable") {
    return { stdout: `RAW_UNAVAIL_${secretToken}`, stderr: `RAW_ERR_${secretToken}`, exitCode: 19 };
  }
  if (outcome === "failed") {
    if (id === "claude") return { stdout: "[]", stderr: `RAW_FAIL_${secretToken}`, exitCode: 0 };
    if (id === "codex")
      return {
        stdout: JSON.stringify({ installed: [] }),
        stderr: `RAW_FAIL_${secretToken}`,
        exitCode: 0,
      };
    if (id === "opencode")
      return {
        stdout: JSON.stringify({ plugin: [] }),
        stderr: `RAW_FAIL_${secretToken}`,
        exitCode: 0,
      };
    if (id === "pi")
      return { stdout: "No packages installed.\n", stderr: `RAW_FAIL_${secretToken}`, exitCode: 0 };
    if (id === "hermes") {
      return {
        stdout:
          argsJoined === "skills snapshot export -"
            ? JSON.stringify({ skills: [], taps: [] })
            : "[]",
        stderr: `RAW_FAIL_${secretToken}`,
        exitCode: 0,
      };
    }
    return {
      stdout: JSON.stringify({ error: "not found" }),
      stderr: `RAW_FAIL_${secretToken}`,
      exitCode: 0,
    };
  }
  // verified
  if (id === "claude") {
    return {
      stdout:
        argsJoined === "plugin marketplace list --json"
          ? JSON.stringify([{ name: "okf-harness", source: "github", repo: "pumblus/okf-harness" }])
          : JSON.stringify([{ id: "okf-harness@okf-harness", enabled: true, errors: [] }]),
      stderr: `RAW_OK_${secretToken}`,
      exitCode: 0,
    };
  }
  if (id === "codex") {
    return {
      stdout: JSON.stringify({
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
      stderr: `RAW_OK_${secretToken}`,
      exitCode: 0,
    };
  }
  if (id === "opencode") {
    return {
      stdout: JSON.stringify({
        plugin: ["@pumblus/okf-harness"],
        plugin_origins: [{ spec: "@pumblus/okf-harness", scope: "global" }],
      }),
      stderr: `RAW_OK_${secretToken}`,
      exitCode: 0,
    };
  }
  if (id === "pi") {
    return {
      stdout:
        "User packages:\n  npm:@pumblus/okf-harness\n    /home/test/.pi/node_modules/@pumblus/okf-harness",
      stderr: `RAW_OK_${secretToken}`,
      exitCode: 0,
    };
  }
  if (id === "hermes") {
    return {
      stdout:
        argsJoined === "skills snapshot export -"
          ? JSON.stringify({
              skills: [{ identifier: "pumblus/okf-harness/okf-harness" }],
              taps: [{ repo: "pumblus/okf-harness" }],
            })
          : JSON.stringify([
              { name: "okf-harness", identifier: "pumblus/okf-harness/okf-harness" },
            ]),
      stderr: `RAW_OK_${secretToken}`,
      exitCode: 0,
    };
  }
  return {
    stdout: JSON.stringify({
      name: "okf-harness",
      source: "openclaw-managed",
      clawhub: { status: "linked", valid: true, ownerHandle: "pumblus", slug: "okf-harness" },
    }),
    stderr: `RAW_OK_${secretToken}`,
    exitCode: 0,
  };
}

describe("@okf-harness/setup formal invariants & historical bug properties", () => {
  it("[998c65e, d9f5f44] rejects Node <22 and forwards arbitrary runtime arguments unchanged to the exact workspace pin", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 21 }), async (major) => {
        let called = false;
        const res = await runSetup(
          ["node", "setup", "--dry-run"],
          { writeOut: () => {}, writeErr: () => {} },
          {
            nodeVersion: `v${major}.9.0`,
            runCommand: async () => {
              called = true;
              return { stdout: "", stderr: "" };
            },
          },
        );
        expect(res.exitCode).toBe(1);
        expect(called).toBe(false);
      }),
      { numRuns: 22 },
    );

    const root = await makeTempRoot();
    const ws = path.join(root, "ws");
    await initWorkspace({ workspaceRoot: ws, name: "Pin WS" });
    const cfgPath = path.join(ws, "okfh.config.yaml");

    await fc.assert(
      fc.asyncProperty(
        fc
          .tuple(fc.nat({ max: 9 }), fc.nat({ max: 20 }), fc.nat({ max: 20 }))
          .map(([a, b, c]) => `${a}.${b}.${c}`),
        fc.array(fc.stringMatching(/^[A-Za-z0-9_./:'"=-]{1,18}$/), { minLength: 1, maxLength: 5 }),
        async (pinVer, runtimeArgs) => {
          await writeFile(
            cfgPath,
            `version: "0.1"\nworkspace:\n  name: Pin WS\n  created_at: "2026-04-01T00:00:00.000Z"\nruntime:\n  version: "${pinVer}"\nokf:\n  bundle_root: wiki\n  profile: okf-harness-default\npaths:\n  raw_inbox: raw/inbox\n  raw_sources: raw/sources\n  wiki_root: wiki\n  manifest: .okfh/manifest.jsonl\nsafety:\n  max_files_changed_per_ingest: 20\n`,
            "utf8",
          );
          let seenCmd = "";
          let seenArgs: string[] = [];
          const res = await runSetup(
            ["node", "setup", "launch", "--workspace", ws, "--", ...runtimeArgs],
            { writeOut: () => {}, writeErr: () => {} },
            {
              nodeVersion: "v24.0.0",
              runCommand: async (cmd, args) => {
                seenCmd = cmd;
                seenArgs = args;
                return { stdout: '{"ok":true}\n', stderr: "", exitCode: 0 };
              },
            },
          );
          expect(res.exitCode).toBe(0);
          expect(seenCmd).toBe("npx");
          expect(seenArgs).toEqual([
            "--loglevel=silent",
            "--yes",
            "--package",
            `@okf-harness/cli@${pinVer}`,
            "okfh",
            ...runtimeArgs,
          ]);
        },
      ),
      { numRuns: 25 },
    );
  });

  it("[4330fa3, 2e671ec, 998c65e] enforces exitCode === 0 iff all 6-host subset verifications pass, exact completed/retry partition, and zero raw probe leak", async () => {
    const root = await makeTempRoot();
    const binDir = path.join(root, "bin");
    await mkdir(binDir, { recursive: true });
    for (const p of supportedNativeIntegrationProfiles) {
      const exe = path.join(binDir, p.command);
      await writeFile(exe, "#!/bin/sh\nexit 0\n", "utf8");
      await chmod(exe, 0o755);
    }

    const agentPlanArb = fc.subarray(ALL_IDS, { minLength: 1 }).chain((ids) =>
      fc.tuple(
        ...ids.map((id) => {
          const stepCount = nativeIntegrationProfile(id).nativeInstallCommands.length;
          return fc.record({
            id: fc.constant(id),
            failStep: fc.integer({ min: 0, max: stepCount }),
            throwOnInstallFail: fc.boolean(),
            probeOutcome: fc.constantFrom<"verified" | "failed" | "unavailable">(
              "verified",
              "failed",
              "unavailable",
            ),
          });
        }),
      ),
    );

    await fc.assert(
      fc.asyncProperty(agentPlanArb, async (entries) => {
        const byId = new Map(entries.map((e) => [e.id, e]));
        const stepCounter = new Map<NativeIntegrationId, number>();
        const secretPrefix = "SECRET_PROBE_LEAK_GUARD";

        const res = await runSetup(
          ["node", "setup", "--agents", entries.map((e) => e.id).join(","), "--yes"],
          { writeOut: () => {}, writeErr: () => {} },
          {
            nodeVersion: "v24.0.0",
            runtimePlatform: "darwin",
            env: { PATH: binDir, HOME: root },
            runCommand: async (cmd, args) => {
              if (cmd === "npm" && args[0] === "ls") {
                return { stdout: '{"dependencies":{}}', stderr: "", exitCode: 0 };
              }
              const base = path.basename(cmd) as NativeIntegrationId;
              const entry = byId.get(base);
              if (!entry) return { stdout: "", stderr: "", exitCode: 0 };
              const profile = nativeIntegrationProfile(base);
              const joined = args.join(" ");
              const isProbe = profile.verification.commands.some(
                (c) => c.args.join(" ") === joined,
              );
              const token = `${secretPrefix}_${base}`;
              if (isProbe) {
                return probeStdoutFor(base, joined, entry.probeOutcome, token);
              }
              const step = (stepCounter.get(base) ?? 0) + 1;
              stepCounter.set(base, step);
              if (entry.failStep === step) {
                if (entry.throwOnInstallFail) {
                  throw Object.assign(new Error(`FAIL_${token}`), {
                    code: 7,
                    stdout: `OUT_${token}`,
                    stderr: `ERR_${token}`,
                  });
                }
                return { stdout: `OUT_${token}`, stderr: `ERR_${token}`, exitCode: 7 };
              }
              return { stdout: `OK_${token}`, stderr: "", exitCode: 0 };
            },
          },
        );

        const allVerified = entries.every((e) => e.probeOutcome === "verified");
        expect(res.exitCode).toBe(allVerified ? 0 : 1);
        expect(`${res.stdout}${res.stderr}`).not.toContain(secretPrefix);
        expect(res.stdout).not.toContain("\nWarnings\n");
        expect(res.stdout).not.toContain("workspace recovery dependency");

        for (const e of entries) {
          const prof = nativeIntegrationProfile(e.id);
          expect(res.stdout).toContain(`- ${prof.label}: ${e.probeOutcome}`);
          if (e.failStep > 0) {
            const cmds = prof.nativeInstallCommands.map((c) => [c.command, ...c.args].join(" "));
            const failedCmd = cmds[e.failStep - 1] ?? "";
            const expectedDone = cmds.slice(0, e.failStep - 1);
            const expectedRetry = cmds.slice(e.failStep - 1);
            const marker = `- ${prof.label} failed at ${failedCmd}\n`;
            const start = res.stdout.indexOf(marker);
            expect(start).toBeGreaterThan(-1);
            const nextBoundary = res.stdout.indexOf("\n- ", start + marker.length);
            const verifyStart = res.stdout.indexOf("Native integration verification\n", start);
            const end =
              nextBoundary !== -1 && nextBoundary < verifyStart ? nextBoundary + 1 : verifyStart;
            const block = res.stdout.slice(start, end);
            if (expectedDone.length > 0) {
              expect(block).toContain(
                `  Completed before failure:\n${expectedDone.map((c) => `  - ${c}\n`).join("")}`,
              );
            } else {
              expect(block).not.toContain("Completed before failure:");
            }
            expect(block).toContain(
              `  Retry from failed command:\n${expectedRetry.map((c) => `  - ${c}\n`).join("")}`,
            );
          }
        }
      }),
      { numRuns: 30 },
    );
  });

  it("[#10 EOF bug] aborts non---yes setup with exit 1 and actionable message when stdin/readLine hits EOF or is closed", async () => {
    const root = await makeTempRoot();
    const binNoShadow = path.join(root, "bin-eof-clean");
    const binShadow = path.join(root, "bin-eof-shadow");
    await mkdir(binNoShadow, { recursive: true });
    await mkdir(binShadow, { recursive: true });
    for (const p of supportedNativeIntegrationProfiles) {
      for (const dir of [binNoShadow, binShadow]) {
        const exe = path.join(dir, p.command);
        await writeFile(exe, "#!/bin/sh\nexit 0\n", "utf8");
        await chmod(exe, 0o755);
      }
    }
    const okfhExe = path.join(binShadow, "okfh");
    await writeFile(okfhExe, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(okfhExe, 0o755);

    type EofMode = "omitted" | "null" | "abort_err" | "closed_err";
    await fc.assert(
      fc.asyncProperty(
        fc.subarray(ALL_IDS, { minLength: 1 }),
        fc.constantFrom<EofMode>("omitted", "null", "abort_err", "closed_err"),
        fc.boolean(),
        async (ids, eofMode, hasShadowing) => {
          const mutatingCalls: string[] = [];
          const readLine =
            eofMode === "omitted"
              ? undefined
              : eofMode === "null"
                ? async () => null
                : eofMode === "abort_err"
                  ? async () => {
                      throw Object.assign(new Error("The operation was aborted"), {
                        code: "ABORT_ERR",
                      });
                    }
                  : async () => {
                      throw Object.assign(new Error("readline was closed"), {
                        code: "ERR_USE_AFTER_CLOSE",
                      });
                    };

          const res = await runSetup(
            ["node", "setup", "--agents", ids.join(",")],
            { writeOut: () => {}, writeErr: () => {}, ...(readLine ? { readLine } : {}) },
            {
              nodeVersion: "v24.0.0",
              runtimePlatform: "darwin",
              env: { PATH: hasShadowing ? binShadow : binNoShadow, HOME: root },
              runCommand: async (cmd, args) => {
                if (cmd === "npm" && args[0] === "ls") {
                  return {
                    stdout: JSON.stringify({
                      dependencies: hasShadowing
                        ? { "@pumblus/okf-harness": { version: "0.5.4" } }
                        : {},
                    }),
                    stderr: "",
                    exitCode: 0,
                  };
                }
                mutatingCalls.push(`${cmd} ${args.join(" ")}`);
                return { stdout: "", stderr: "", exitCode: 0 };
              },
            },
          );

          expect(res.exitCode).toBe(1);
          expect(res.stderr).toContain("pass --yes for non-interactive setup");
          expect(mutatingCalls).toEqual([]);
        },
      ),
      { numRuns: 24 },
    );
  });
});
