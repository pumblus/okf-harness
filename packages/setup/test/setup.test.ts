import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type RunSetupCommand,
  type RunSetupOptions,
  runSetup,
  type SetupIo,
} from "../src/index.js";
import { makeTempDir as mkdtemp } from "./helpers.js";

const captureIo = (readLine?: SetupIo["readLine"]) => {
  const io = {
    stdout: "",
    stderr: "",
    writeOut: (c: string) => {
      io.stdout += c;
    },
    writeErr: (c: string) => {
      io.stderr += c;
    },
    ...(readLine ? { readLine } : {}),
  };
  return io;
};

async function fakeBin(...names: string[]): Promise<string> {
  const bin = await mkdtemp(path.join(tmpdir(), "okfh-setup-bin-"));
  await mkdir(bin, { recursive: true });
  for (const name of names) {
    const p = path.join(bin, name);
    await writeFile(p, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(p, 0o755);
  }
  return bin;
}

async function writeWsCfg(ws: string, name: string, pin?: string): Promise<void> {
  const rt = pin === undefined ? "" : `runtime:\n  version: "${pin}"\n`;
  await writeFile(
    path.join(ws, "okfh.config.yaml"),
    `version: "0.1"\nworkspace:\n  name: ${name}\n  created_at: "2026-01-01T00:00:00.000Z"\n${rt}okf:\n  bundle_root: wiki\n  profile: default\npaths:\n  raw_inbox: raw/inbox\n  raw_sources: raw/sources\n  wiki_root: wiki\n  manifest: raw/manifest.jsonl\nsafety:\n  raw_sources_immutable: true\n  max_files_changed_per_ingest: 50\n`,
    "utf8",
  );
}

async function snapshotTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) {
      const full = path.join(e.parentPath, e.name);
      out[path.relative(root, full)] = await readFile(full, "utf8");
    }
  }
  return out;
}

function verifiedProbeStdout(command: string, args: string[]): string {
  const joined = args.join(" ");
  if (joined === "plugin marketplace list --json")
    return JSON.stringify([{ name: "okf-harness", source: "github", repo: "pumblus/okf-harness" }]);
  if (joined === "plugin list --json") {
    const src = { sourceType: "git", source: "https://github.com/pumblus/okf-harness.git" };
    return path.basename(command).startsWith("claude")
      ? JSON.stringify([{ id: "okf-harness@okf-harness", enabled: true, errors: [] }])
      : JSON.stringify({
          installed: [
            {
              pluginId: "okf-harness@okf-harness",
              marketplaceName: "okf-harness",
              installed: true,
              enabled: true,
              marketplaceSource: src,
            },
          ],
        });
  }
  if (joined === "debug config --pure")
    return JSON.stringify({
      plugin: ["@pumblus/okf-harness"],
      plugin_origins: [{ spec: "@pumblus/okf-harness", scope: "global" }],
    });
  if (joined === "list --no-approve")
    return "User packages:\n  npm:@pumblus/okf-harness\n    /home/test/.pi/node_modules/@pumblus/okf-harness";
  if (joined === "skills snapshot export -")
    return JSON.stringify({
      skills: [{ identifier: "pumblus/okf-harness/okf-harness" }],
      taps: [{ repo: "pumblus/okf-harness" }],
    });
  if (joined === "skills search okf-harness --source github --json")
    return JSON.stringify([{ name: "okf-harness", identifier: "pumblus/okf-harness/okf-harness" }]);
  if (joined === "skills info okf-harness --json")
    return JSON.stringify({
      name: "okf-harness",
      source: "openclaw-managed",
      clawhub: { status: "linked", valid: true, ownerHandle: "pumblus", slug: "okf-harness" },
    });
  return "";
}

const defaultRunner =
  (
    runs?: Array<{
      command: string;
      args: string[];
      cwd?: string | undefined;
      shell?: boolean | undefined;
    }>,
  ): RunSetupCommand =>
  async (command, args, opts) => {
    runs?.push({ command, args, cwd: opts.cwd, shell: opts.shell });
    if (command === "npm" && args[0] === "ls") return { stdout: '{"dependencies":{}}', stderr: "" };
    return { stdout: verifiedProbeStdout(command, args), stderr: "" };
  };

const execSetup = (args: string[], opts: RunSetupOptions = {}, readLine?: SetupIo["readLine"]) =>
  runSetup(["node", "okf-harness-setup", ...args], captureIo(readLine), {
    nodeVersion: "v22.0.0",
    ...opts,
  });

describe("@okf-harness/setup", () => {
  it("delegates pinned launch, handles missing/invalid pins, missing workspaces, and runtime failures", async () => {
    // 1. Pinned delegation
    const ws = await mkdtemp(path.join(tmpdir(), "okfh-launch-"));
    await writeWsCfg(ws, "Launcher", "1.2.3");
    const before = await snapshotTree(ws);
    const runs: Array<{
      command: string;
      args: string[];
      cwd?: string | undefined;
      shell?: boolean | undefined;
    }> = [];
    const delegated = await execSetup(
      ["launch", "--workspace", ws, "--", "status", "--json", "--limit=2"],
      {
        env: { PATH: "/test/bin", PWD: ws },
        runtimePlatform: "win32",
        runCommand: async (c, a, o) => {
          runs.push({ command: c, args: a, cwd: o.cwd, shell: o.shell });
          return { exitCode: 23, stdout: "out\n", stderr: "err\n" };
        },
      },
    );
    const inv = {
      command: "npx" as const,
      args: [
        "--loglevel=silent",
        "--yes",
        "--package",
        "@okf-harness/cli@1.2.3",
        "okfh",
        "status",
        "--json",
        "--limit=2",
      ],
    };
    expect(runs).toEqual([{ ...inv, cwd: ws, shell: false }]);
    expect(delegated).toEqual({
      exitCode: 23,
      stdout: "out\n",
      stderr: "err\n",
      outcome: { code: "DELEGATED", workspaceRoot: ws, invocation: inv },
    });
    expect(await snapshotTree(ws)).toEqual(before);

    // 2. Pin-less workspace -> RUNTIME_PIN_MISSING
    const pinless = await mkdtemp(path.join(tmpdir(), "okfh-pinless-"));
    await writeWsCfg(pinless, "Pinless");
    const rPinless = await execSetup(["launch", "--workspace", pinless, "--", "status"], {
      env: { PATH: "" },
      runCommand: defaultRunner(),
    });
    expect(rPinless.exitCode).toBe(1);
    expect(JSON.parse(rPinless.stderr)).toMatchObject({
      ok: false,
      command: "launch",
      workspace: pinless,
      data: { outcome: "RUNTIME_PIN_MISSING" },
      error: { code: "RUNTIME_PIN_MISSING" },
    });

    // 3. Invalid runtime pin -> CONFIG_INVALID
    const invalidWs = await mkdtemp(path.join(tmpdir(), "okfh-badpin-"));
    await writeWsCfg(invalidWs, "BadPin", "latest");
    const rInvalid = await execSetup(["launch", "--workspace", invalidWs, "--", "status"], {
      env: { PATH: "" },
      runCommand: defaultRunner(),
    });
    expect(JSON.parse(rInvalid.stderr)).toMatchObject({
      error: { code: "CONFIG_INVALID" },
      data: { issues: [expect.objectContaining({ path: "runtime.version" })] },
    });

    // 4. Missing workspace (both implicit PWD and explicit --workspace)
    const emptyDir = await mkdtemp(path.join(tmpdir(), "okfh-nows-"));
    for (const argv of [
      ["launch", "--", "status"],
      ["launch", "--workspace", emptyDir, "--", "status"],
    ]) {
      const rNoWs = await execSetup(argv, {
        env: { PATH: "", PWD: emptyDir },
        runCommand: defaultRunner(),
      });
      expect(rNoWs.outcome).toEqual({ code: "WORKSPACE_NOT_FOUND", startDir: emptyDir });
    }

    // 5. Execution failure before start vs exit after runtimeStarted
    const rFail = await execSetup(["launch", "--workspace", ws, "--", "check"], {
      env: { PATH: "" },
      runCommand: async () => {
        throw Object.assign(new Error("net down"), { code: 1, stderr: "npm err" });
      },
    });
    expect(JSON.parse(rFail.stderr)).toMatchObject({ error: { code: "RUNTIME_EXECUTION_FAILED" } });

    const rStarted = await execSetup(["launch", "--workspace", ws, "--", "check"], {
      env: { PATH: "" },
      runCommand: async () => {
        throw Object.assign(new Error("failed"), {
          code: 42,
          runtimeStarted: true,
          stdout: "s-out\n",
          stderr: "s-err\n",
        });
      },
    });
    expect(rStarted).toMatchObject({
      exitCode: 42,
      stdout: "s-out\n",
      stderr: "s-err\n",
      outcome: { code: "DELEGATED" },
    });
  });

  it("executes local/Windows pinned runtime shims without shell argument mangling", async () => {
    const ws = await mkdtemp(path.join(tmpdir(), "okfh-win-ws-"));
    const bin = await fakeBin("npx.cmd");
    await writeWsCfg(ws, "WinWS", "1.2.3");
    const npmBin = path.join(bin, "node_modules", "npm", "bin");
    await mkdir(npmBin, { recursive: true });
    await writeFile(
      path.join(npmBin, "npx-cli.js"),
      'const {spawnSync}=require("node:child_process");const a=process.argv.slice(2);const r=spawnSync(process.execPath,a.slice(a.indexOf("node")+1),{stdio:"inherit"});process.exit(r.status??1);\n',
    );
    const pkgBin = path.join(bin, "runtime", "node_modules", ".bin");
    const pkgRoot = path.join(bin, "runtime", "node_modules", "@okf-harness", "cli");
    await mkdir(pkgBin, { recursive: true });
    await mkdir(path.join(pkgRoot, "dist"), { recursive: true });
    await writeFile(
      path.join(pkgRoot, "package.json"),
      JSON.stringify({ name: "@okf-harness/cli", version: "1.2.3", bin: { okfh: "dist/main.js" } }),
    );
    await writeFile(
      path.join(pkgRoot, "dist", "main.js"),
      "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
    );

    const res = await execSetup(["launch", "--workspace", ws, "--", "status", "value & whoami"], {
      env: { PATH: [bin, pkgBin].join(path.delimiter), PATHEXT: ".CMD" },
      runtimePlatform: "win32",
    });
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(["status", "value & whoami"]);
  });

  it("validates flags, dry-run plans, Node >=22 requirement, and OpenClaw opt-in rules", async () => {
    const bin = await fakeBin("codex", "openclaw");
    for (const form of [["--agents", "codex"], ["--agents=codex"], ["--agents=codex,pi"]]) {
      const ok = await execSetup(["--dry-run", ...form], { env: { PATH: bin } });
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout).toContain("[x] Codex");
    }
    for (const [bad, frag] of [
      [["--agents"], "argument missing"],
      [["--agents", "nope"], "Setup agents must be:"],
      [["--nope"], "Unknown option '--nope'"],
      [["stray"], "Unexpected argument 'stray'"],
    ] as const) {
      const failed = await execSetup([...bad], { env: { PATH: bin } });
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).toContain(frag);
    }

    const plan = await execSetup(["--dry-run"], { env: { PATH: bin } });
    expect(plan.stdout).toContain("[x] Codex - native-supported - detected - selected");
    expect(plan.stdout).toContain("[ ] OpenClaw - native-supported - detected - opt-in");
    expect(plan.stdout).toContain("Install later");
    expect(plan.stdout).toContain("Remote checks: not requested.");
    expect(plan.stdout).not.toContain("\nWarnings\n");
    expect(plan.stdout).not.toContain("workspace recovery dependency");

    const remote = await execSetup(["--dry-run", "--verify-remote"], { env: { PATH: "" } });
    expect(remote.stdout).toContain("Remote checks: requested with --verify-remote");
    expect(remote.stdout).not.toContain("\nWarnings\n");
    expect(remote.stdout).not.toContain("workspace recovery dependency");

    const oldNode = await execSetup(["--dry-run"], { env: { PATH: "" }, nodeVersion: "v20.19.0" });
    expect(oldNode.exitCode).toBe(1);
    expect(oldNode.stderr).toContain("https://nodejs.org");
    expect(oldNode.stderr).not.toMatch(/\b(?:brew|apt|yum|dnf|nvm|npm|pnpm|yarn)\b/);

    const explicitClaw = await execSetup(["--agents", "openclaw", "--yes", "--dry-run"], {
      env: { PATH: bin },
    });
    expect(explicitClaw.stdout).toContain("[x] OpenClaw - native-supported - detected - selected");
  });

  it("installs native integrations across POSIX/Windows, OpenClaw prompts, and shadowing cleanup", async () => {
    // Auto-select skips OpenClaw; Windows .cmd uses shim cwd+shell
    const winBin = await fakeBin("codex.cmd");
    const winRuns: Array<{ command: string; args: string[]; cwd?: string; shell?: boolean }> = [];
    const rWin = await execSetup(["--agents", "codex", "--yes"], {
      env: { PATH: winBin, PATHEXT: ".CMD" },
      runtimePlatform: "win32",
      runCommand: defaultRunner(winRuns),
    });
    expect(rWin.exitCode).toBe(0);
    expect(winRuns).toContainEqual(
      expect.objectContaining({ command: "codex.cmd", cwd: winBin, shell: true }),
    );

    // Interactive OpenClaw safety note + Hermes tap
    const clawBin = await fakeBin("openclaw", "hermes");
    let promptSeen = "";
    const rClaw = await execSetup(
      ["--agents", "openclaw,hermes"],
      { env: { PATH: clawBin }, runCommand: defaultRunner() },
      async (q) => {
        promptSeen = q;
        return "y";
      },
    );
    expect(rClaw.exitCode).toBe(0);
    expect(rClaw.stdout).toContain("OpenClaw safety note:");
    expect(rClaw.stdout).toContain("- Hermes Agent: verified");
    expect(promptSeen).toBe("Install selected native integrations? [Y/n] ");

    // Shadowing cleanup: dry-run, accepted cleanup, and declined cleanup
    const shBin = await fakeBin("okfh", "codex");
    let bootInstalled = true;
    const rClean = await execSetup(["--agents", "codex", "--yes"], {
      env: { PATH: shBin },
      runCommand: async (c, a, o) => {
        if (c === "npm" && a[0] === "ls") {
          return {
            stdout: JSON.stringify({
              dependencies: bootInstalled ? { "@pumblus/okf-harness": { version: "0.5.4" } } : {},
            }),
            stderr: "",
          };
        }
        if (c === "npm" && a[0] === "uninstall") {
          bootInstalled = false;
          await rm(path.join(shBin, "okfh"));
        }
        return defaultRunner()(c, a, o);
      },
    });
    expect(rClean.exitCode).toBe(0);
    expect(rClean.stdout).toContain("Shadowing global install cleanup verified.");

    const shBin2 = await fakeBin("okfh", "codex");
    const prompts: string[] = [];
    const rDeclined = await execSetup(
      ["--agents", "codex"],
      { env: { PATH: shBin2 }, runCommand: defaultRunner() },
      async (p) => {
        prompts.push(p);
        return prompts.length === 1 ? "n" : "y";
      },
    );
    expect(rDeclined.exitCode).toBe(0);
    expect(rDeclined.stdout).toContain("Shadowing global install removal skipped.");
    expect(rDeclined.stdout).toContain("Shadowing global installs remaining:");
  });

  it("handles partial install failures, secret redaction, and failed/unavailable verifications", async () => {
    const bin = await fakeBin("claude", "codex");
    // Install command fails with SECRET output, but final verification passes -> exit 0 & no leaked secrets
    const rRecovered = await execSetup(["--agents", "claude,codex", "--yes"], {
      env: { PATH: bin },
      runCommand: async (c, a, o) => {
        if (a.join(" ") === "plugin install okf-harness@okf-harness") {
          throw Object.assign(new Error("SECRET msg"), {
            code: 9,
            stdout: "SECRET out",
            stderr: "SECRET err",
          });
        }
        return defaultRunner()(c, a, o);
      },
    });
    expect(rRecovered.exitCode).toBe(0);
    expect(rRecovered.stdout).toContain("Completed before failure:");
    expect(rRecovered.stdout).toContain("Retry from failed command:");
    expect(rRecovered.stderr).toContain("Exit code: 9");
    expect(`${rRecovered.stdout}${rRecovered.stderr}`).not.toContain("SECRET");

    // Failed & unavailable verifications -> exit 1 & no leaked probe secrets
    const rUnverified = await execSetup(["--agents", "claude,codex", "--yes"], {
      env: { PATH: bin },
      runCommand: async (c, a) => {
        if (c === "npm") return { stdout: '{"dependencies":{}}', stderr: "" };
        if (a.join(" ") === "plugin marketplace list --json") return { stdout: "[]", stderr: "" };
        if (a.join(" ") === "plugin list --json" && c.endsWith("claude"))
          return { stdout: "[]", stderr: "" };
        if (a.join(" ") === "plugin list --json" && c.endsWith("codex")) {
          throw Object.assign(new Error("SECRET probe"), { code: 17, stderr: "SECRET" });
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(rUnverified.exitCode).toBe(1);
    expect(rUnverified.stdout).toContain("- Claude Code: failed");
    expect(rUnverified.stdout).toContain("- Codex: unavailable");
    expect(rUnverified.stdout).toContain("Exit code: 17");
    expect(`${rUnverified.stdout}${rUnverified.stderr}`).not.toContain("SECRET");
  });
});
