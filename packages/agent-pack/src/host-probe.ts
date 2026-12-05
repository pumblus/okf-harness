import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";
import {
  collectShadowingGlobalInstalls,
  type DetectedShadowingGlobalInstall,
  isShadowingOkfhExecutable,
  type NativeInstallCommand,
  type NativeIntegrationProbeResult,
  parseGlobalPackageVersion,
} from "./profiles.js";

export type ProbeRunner = (
  command: string,
  args: string[],
  options: {
    cwd?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    shell?: boolean | undefined;
  },
) => Promise<{ stdout: string; stderr: string; exitCode?: number | undefined }>;

export async function findExecutable(
  command: string,
  env: NodeJS.ProcessEnv,
  accept: (executablePath: string) => boolean = () => true,
): Promise<string | undefined> {
  const exts = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const candidates = [
    command,
    ...exts.map((e) => `${command}${e}`),
    ...exts.map((e) => `${command}${e.toUpperCase()}`),
  ];
  for (const dir of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    for (const c of candidates) {
      const p = path.join(dir, c);
      try {
        if ((await stat(p)).isFile()) {
          await access(p, constants.X_OK);
          if (accept(p)) return p;
        }
      } catch {
        // continue search
      }
    }
  }
  return undefined;
}

export async function probeCommands(
  commands: readonly NativeInstallCommand[],
  run: ProbeRunner,
  options: {
    env: NodeJS.ProcessEnv;
    invocation: (command: string) => { command: string; cwd?: string; shell: boolean };
    onProbe?: (command: NativeInstallCommand) => void;
  },
): Promise<NativeIntegrationProbeResult[]> {
  const results: NativeIntegrationProbeResult[] = [];
  for (const cmd of commands) {
    options.onProbe?.(cmd);
    const inv = options.invocation(cmd.command);
    try {
      const r = await run(inv.command, cmd.args, {
        ...(inv.cwd === undefined ? {} : { cwd: inv.cwd }),
        env: options.env,
        shell: inv.shell,
      });
      const exitCode = r.exitCode ?? 0;
      results.push({ stdout: r.stdout, exitCode });
      if (exitCode !== 0) break;
    } catch (error) {
      const exitCode = commandExitCode(error);
      results.push({ stdout: "", ...(exitCode === undefined ? {} : { exitCode }) });
      break;
    }
  }
  return results;
}

const WIN_SHELL_ALLOWLIST = new Set(["git", "npm", "okfh", "pnpm"]);
export const shouldUseWindowsShell = (
  platform: NodeJS.Platform | string,
  executable: string,
): boolean => platform === "win32" && WIN_SHELL_ALLOWLIST.has(executable);

export const pathApiFor = (platform: NodeJS.Platform | string): typeof path.posix =>
  platform === "win32" ? path.win32 : path.posix;

export function windowsShellInvocation(
  command: string,
  executablePath: string | undefined,
  runtimePlatform: NodeJS.Platform | string,
): { command: string; cwd?: string; shell: boolean } {
  const resolved = executablePath ?? command;
  const api = pathApiFor(runtimePlatform);
  const ext = executablePath ? api.extname(executablePath).toLowerCase() : "";
  const shell =
    runtimePlatform === "win32" &&
    executablePath !== undefined &&
    (ext === ".bat" || ext === ".cmd");
  return {
    command: shell ? api.basename(resolved) : resolved,
    ...(shell ? { cwd: api.dirname(resolved) } : {}),
    shell,
  };
}

export async function detectShadowingGlobalInstalls(options: {
  env: NodeJS.ProcessEnv;
  runCommand: ProbeRunner;
  runtimePlatform: NodeJS.Platform | string;
}): Promise<DetectedShadowingGlobalInstall[]> {
  const [executablePath, bootstrapVersion] = await Promise.all([
    findExecutable("okfh", options.env, isShadowingOkfhExecutable),
    detectGlobalPackageVersion("@pumblus/okf-harness", options),
  ]);
  return collectShadowingGlobalInstalls({
    ...(executablePath === undefined ? {} : { executablePath }),
    ...(bootstrapVersion === undefined ? {} : { bootstrapVersion }),
  });
}

export async function detectGlobalPackageVersion(
  packageName: string,
  options: {
    env: NodeJS.ProcessEnv;
    runCommand: ProbeRunner;
    runtimePlatform: NodeJS.Platform | string;
  },
): Promise<string | undefined> {
  try {
    const r = await options.runCommand("npm", ["ls", "-g", packageName, "--json", "--depth=0"], {
      env: options.env,
      shell: shouldUseWindowsShell(options.runtimePlatform, "npm"),
    });
    return parseGlobalPackageVersion(r.stdout, packageName);
  } catch (error) {
    return parseGlobalPackageVersion(commandStdout(error), packageName);
  }
}

export function commandExitCode(error: unknown): number | undefined {
  const e = error as { exitCode?: unknown; code?: unknown } | null;
  if (typeof e !== "object" || e === null) return undefined;
  if (typeof e.exitCode === "number") return e.exitCode;
  return typeof e.code === "number" ? e.code : undefined;
}

export const commandStdout = (error: unknown): string => {
  const v = (error as { stdout?: unknown } | null)?.stdout;
  return typeof v === "string" ? v : "";
};

export const commandStderr = (error: unknown): string => {
  const v = (error as { stderr?: unknown } | null)?.stderr;
  return typeof v === "string" ? v : "";
};

export function commandErrorDetails(error: unknown): string {
  if (error instanceof Error) {
    const out = [commandStdout(error), commandStderr(error)].filter(Boolean).join("\n").trim();
    return out.length > 0 ? `${error.message}\n${out}` : error.message;
  }
  return String(error);
}

export function nodeErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}
