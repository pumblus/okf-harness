import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeTempDir as mkdtemp } from "./helpers.js";

const repoRoot = path.resolve(import.meta.dirname, "../../..");
const bash = (await findCommand("bash")) ?? "";
const powershell = (await findCommand("pwsh")) ?? "";

describe("installer scripts", { timeout: 60_000 }, () => {
  for (const [label, bin, scriptArgs] of [
    ["macOS/Linux", bash, [path.join(repoRoot, "install.sh")]],
    [
      "Windows",
      powershell,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(repoRoot, "install.ps1")],
    ],
  ] as const) {
    it(`delegates ${label} setup to @okf-harness/setup@latest with argument pass-through`, {
      skip: bin === "",
    }, async () => {
      const fx = await createInstallerFixture();
      const res = await run(bin, [...scriptArgs, "--dry-run", "--agents", "codex"], {
        ...process.env,
        OKFH_ARGS_FILE: fx.argsFile,
        OKFH_FAKE_NODE_MAJOR: "22",
        PATH: fx.bin,
        Path: fx.bin,
      });
      expect(res.code).toBe(0);
      expect((await readFile(fx.argsFile, "utf8")).split(/\r?\n/).filter(Boolean)).toEqual([
        "--yes",
        "@okf-harness/setup@latest",
        "--dry-run",
        "--agents",
        "codex",
      ]);
    });

    it(`rejects old Node.js on ${label} without package-manager install advice`, {
      skip: bin === "",
    }, async () => {
      const fx = await createInstallerFixture();
      const res = await run(bin, [...scriptArgs, "--dry-run"], {
        ...process.env,
        OKFH_FAKE_NODE_MAJOR: "20",
        PATH: fx.bin,
        Path: fx.bin,
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("Node.js 22 or newer");
      expect(res.stderr).toContain("https://nodejs.org");
      expect(res.stderr).not.toMatch(/\b(?:brew|apt|yum|dnf|nvm|winget|choco|scoop)\b/i);
    });
  }

  it("keeps installer scripts as thin setup launchers", async () => {
    for (const file of ["install.sh", "install.ps1"]) {
      const script = await readFile(path.join(repoRoot, file), "utf8");
      expect(script).toContain("@okf-harness/setup@latest");
      expect(script).not.toMatch(
        /\bokfh\b|workspace|bootstrap|plugin|codex|claude|opencode|hermes|openclaw/i,
      );
    }
  });
});

async function createInstallerFixture(): Promise<{ argsFile: string; bin: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "okfh-installer-"));
  const bin = path.join(root, "bin");
  const argsFile = path.join(root, "args.txt");
  await mkdir(bin, { recursive: true });
  await writeFile(
    path.join(bin, "node"),
    '#!/bin/sh\nmajor="$OKFH_FAKE_NODE_MAJOR"\nif [ -z "$major" ]; then major="22"; fi\nif [ "$1" = "-e" ]; then [ "$major" -ge 22 ]; exit $?; fi\nif [ "$1" = "-p" ]; then printf "%s.0.0\\n" "$major"; exit 0; fi\nprintf "v%s.0.0\\n" "$major"\n',
  );
  await chmod(path.join(bin, "node"), 0o755);
  await writeFile(
    path.join(bin, "npx"),
    '#!/bin/sh\n: > "$OKFH_ARGS_FILE"\nfor arg in "$@"; do printf "%s\\n" "$arg" >> "$OKFH_ARGS_FILE"; done\n',
  );
  await chmod(path.join(bin, "npx"), 0o755);
  await writeFile(
    path.join(bin, "node.cmd"),
    '@echo off\r\nif "%1"=="-e" (\r\n  if "%OKFH_FAKE_NODE_MAJOR%"=="20" exit /b 1\r\n  if "%OKFH_FAKE_NODE_MAJOR%"=="21" exit /b 1\r\n  exit /b 0\r\n)\r\nif "%1"=="-p" (\r\n  echo %OKFH_FAKE_NODE_MAJOR%.0.0\r\n  exit /b 0\r\n)\r\necho v%OKFH_FAKE_NODE_MAJOR%.0.0\r\nexit /b 0\r\n',
  );
  await writeFile(
    path.join(bin, "npx.cmd"),
    '@echo off\r\nbreak > "%OKFH_ARGS_FILE%"\r\n:loop\r\nif "%~1"=="" exit /b 0\r\necho %~1>> "%OKFH_ARGS_FILE%"\r\nshift\r\ngoto loop\r\n',
  );
  return { argsFile, bin };
}

async function findCommand(cmd: string): Promise<string | undefined> {
  const exts = process.platform === "win32" ? [cmd, `${cmd}.cmd`, `${cmd}.exe`] : [cmd];
  const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const c of exts) {
      const full = path.join(dir, c);
      try {
        await access(full, mode);
      } catch {
        continue;
      }
      if ((await run(full, ["--version"], process.env)).code === 0) return full;
    }
  }
  return undefined;
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number; stderr: string; stdout: string }>((resolve) => {
    let stdout = "";
    let stderr = "";
    try {
      const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout?.on("data", (c) => {
        stdout += c;
      });
      child.stderr?.on("data", (c) => {
        stderr += c;
      });
      child.on("error", (e) => resolve({ code: 1, stderr: e.message, stdout }));
      child.on("close", (code) => resolve({ code: code ?? 1, stderr, stdout }));
    } catch (e) {
      resolve({ code: 1, stderr: e instanceof Error ? e.message : String(e), stdout });
    }
  });
}
