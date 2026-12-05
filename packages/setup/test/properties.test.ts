import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { initWorkspace } from "@okf-harness/core";
import fc from "fast-check";
import { describe, expect, it, onTestFinished } from "vitest";
import { runSetup } from "../src/index.js";

async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "okfh-setup-prop-"));
  onTestFinished(() => rm(dir, { force: true, recursive: true }));
  return dir;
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

  it("[4330fa3, 2e671ec, 998c65e] returns exit 0 iff every selected integration verifies cleanly and reports retry steps on partial failure", async () => {
    const root = await makeTempRoot();
    const binDir = path.join(root, "bin");
    await mkdir(binDir, { recursive: true });
    const codexBin = path.join(binDir, "codex");
    await writeFile(codexBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "verified",
          "install-fail-step-1",
          "install-fail-step-2",
          "probe-unverified",
        ),
        async (scenario) => {
          let step = 0;
          const res = await runSetup(
            ["node", "setup", "--agents", "codex", "--yes"],
            { writeOut: () => {}, writeErr: () => {} },
            {
              nodeVersion: "v24.0.0",
              runtimePlatform: "darwin",
              env: { PATH: binDir, HOME: root },
              runCommand: async (_cmd, args) => {
                if (args[0] === "ls") return { stdout: "{}", stderr: "", exitCode: 0 };
                if (args[0] === "plugin" && args[1] === "list") {
                  if (scenario === "verified") {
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
                      stderr: "",
                      exitCode: 0,
                    };
                  }
                  return { stdout: JSON.stringify({ installed: [] }), stderr: "", exitCode: 0 };
                }
                step += 1;
                if (
                  (scenario === "install-fail-step-1" && step === 1) ||
                  (scenario === "install-fail-step-2" && step === 2)
                ) {
                  return { stdout: "", stderr: "boom", exitCode: 2 };
                }
                return { stdout: "{}", stderr: "", exitCode: 0 };
              },
            },
          );
          if (scenario === "verified") {
            expect(res.exitCode).toBe(0);
          } else {
            expect(res.exitCode).toBe(1);
            if (scenario === "install-fail-step-2") {
              expect(res.stdout).toContain("Completed before failure:");
              expect(res.stdout).toContain("Retry from failed command:");
            }
          }
        },
      ),
      { numRuns: 12 },
    );
  });
});
