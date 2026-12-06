import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export type ProbeRunner = (
  command: string,
  args: string[],
  options: {
    cwd?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    shell?: boolean | undefined;
  },
) => Promise<{ stdout: string; stderr: string; exitCode?: number }>;

export const pathApiFor = (p: NodeJS.Platform | string): typeof path.posix | typeof path.win32 =>
  p === "win32" ? path.win32 : path.posix;
export const nodeErrorCode = (e: unknown): string | undefined => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : undefined;
};
export const commandExitCode = (e: unknown): number | undefined => {
  const c = e as { code?: unknown; exitCode?: unknown } | null;
  return typeof c?.exitCode === "number"
    ? c.exitCode
    : typeof c?.code === "number"
      ? c.code
      : undefined;
};
const strProp = (e: unknown, k: "stdout" | "stderr"): string => {
  const v = (e as Record<string, unknown> | null)?.[k];
  return typeof v === "string" ? v : "";
};
export const commandStdout = (e: unknown): string => strProp(e, "stdout");
export const commandStderr = (e: unknown): string => strProp(e, "stderr");
export const commandErrorDetails = (e: unknown): string => {
  const msg = e instanceof Error ? e.message.trim() : String(e).trim();
  return [msg, commandStdout(e).trim(), commandStderr(e).trim()]
    .filter((s, i, a) => s.length > 0 && a.indexOf(s) === i)
    .join("\n");
};

const WIN32_ALLOW = new Set("git npm okfh pnpm".split(" "));
export const shouldUseWindowsShell = (platform: NodeJS.Platform | string, exe: string): boolean =>
  platform === "win32" && WIN32_ALLOW.has(exe.toLowerCase());

export function windowsShellInvocation(
  command: string,
  exePath: string | undefined,
  platform: NodeJS.Platform | string,
): { command: string; cwd?: string; shell: boolean } {
  if (exePath === undefined) return { command, shell: shouldUseWindowsShell(platform, command) };
  if (platform !== "win32") return { command: exePath, shell: false };
  const ext = path.win32.extname(exePath).toLowerCase();
  return ext === ".cmd" || ext === ".bat"
    ? { command: path.win32.basename(exePath), cwd: path.win32.dirname(exePath), shell: true }
    : { command: exePath, shell: false };
}

export async function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  accept: (executablePath: string) => boolean = () => true,
  pathDelimiter: string = path.delimiter,
): Promise<string | undefined> {
  const dirs = (env.PATH ?? env.Path ?? "").split(pathDelimiter).filter(Boolean);
  const rawExts = env.PATHEXT ?? (process.platform === "win32" ? ".EXE;.CMD;.BAT;.COM" : "");
  const exts = [
    "",
    ...new Set(
      rawExts
        .split(";")
        .filter(Boolean)
        .flatMap((e) => [e.toLowerCase(), e.toUpperCase()]),
    ),
  ];
  const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      try {
        await access(candidate, mode);
        if ((await stat(candidate)).isFile() && accept(candidate)) return candidate;
      } catch {
        // continue
      }
    }
  }
  return undefined;
}

function sanitizeChildEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  if (process.platform !== "win32") return env;
  const src = env ?? process.env;
  const pathVal = src.PATH ?? src.Path ?? src.path;
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(src)) {
    if (k.toLowerCase() === "path") continue;
    out[k] = v;
  }
  if (pathVal !== undefined) out.PATH = pathVal;
  return out;
}

const execFileAsync = promisify(execFile);
export const defaultProbeRunner: ProbeRunner = async (cmd, args, opts) => {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    cwd: opts.cwd,
    env: sanitizeChildEnv(opts.env),
    maxBuffer: Number.MAX_SAFE_INTEGER,
    shell: opts.shell === true,
    windowsHide: true,
  });
  return { stdout: String(stdout), stderr: String(stderr), exitCode: 0 };
};

export async function probeCommands(
  commands: readonly NativeInstallCommand[],
  runCommand: ProbeRunner = defaultProbeRunner,
  options: {
    env?: NodeJS.ProcessEnv;
    invocation?: (command: string) => { command: string; cwd?: string; shell: boolean };
    onProbe?: (command: NativeInstallCommand) => void;
  } = {},
): Promise<NativeIntegrationProbeResult[]> {
  const out: NativeIntegrationProbeResult[] = [];
  for (const c of commands) {
    options.onProbe?.(c);
    const inv = options.invocation
      ? options.invocation(c.command)
      : { command: c.command, shell: false };
    try {
      const res = await runCommand(inv.command, c.args, {
        ...(inv.cwd === undefined ? {} : { cwd: inv.cwd }),
        ...(options.env === undefined ? {} : { env: options.env }),
        shell: inv.shell,
      });
      const code = res.exitCode ?? 0;
      out.push({ stdout: res.stdout, exitCode: code });
      if (code !== 0) break;
    } catch (e) {
      const code = commandExitCode(e);
      out.push(
        nodeErrorCode(e) === "ENOENT" || code === undefined
          ? { stdout: "" }
          : { stdout: "", exitCode: code },
      );
      break;
    }
  }
  return out;
}

type GlobalProbeOptions = {
  env?: NodeJS.ProcessEnv | undefined;
  runCommand?: ProbeRunner | undefined;
  runtimePlatform?: NodeJS.Platform | string | undefined;
};

const NPMRC_OVERRIDE_RE = /^\s*(?:prefix|globalconfig)\s*=/im;
const WIN_MSI_PREFIX_RE = /^\s*prefix\s*=\s*\$\{APPDATA\}[\\/]npm\s*$/i;

async function hasNpmrcOverride(rcPath: string): Promise<"none" | "override" | "error"> {
  try {
    const txt = await readFile(rcPath, "utf8");
    return NPMRC_OVERRIDE_RE.test(txt) ? "override" : "none";
  } catch (e) {
    return nodeErrorCode(e) === "ENOENT" ? "none" : "error";
  }
}

export async function fastDetectGlobalPackageVersion(
  packageName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform | string,
  host: { execPath: string; platform: NodeJS.Platform | string } = {
    execPath: process.execPath,
    platform: process.platform,
  },
): Promise<{ hit: true; version: string | undefined } | { hit: false }> {
  if (platform !== host.platform) return { hit: false };
  let appData: string | undefined;
  for (const [k, v] of Object.entries(env)) {
    if (
      /^(?:prefix|destdir|npm_config_(?:prefix|global_prefix|userconfig|globalconfig))$/i.test(k) &&
      v?.trim()
    )
      return { hit: false };
    if (k.toLowerCase() === "appdata") appData = v;
  }
  const sep = platform === "win32" ? ";" : ":";
  const npmPath = await findExecutable("npm", env, undefined, sep);
  if (!npmPath) return { hit: true, version: undefined };
  const [npmReal, nodeReal] = await Promise.all([
    realpath(npmPath).catch(() => npmPath),
    realpath(host.execPath).catch(() => host.execPath),
  ]);
  const nodeDir = path.dirname(nodeReal);
  const nodePrefix = platform === "win32" ? nodeDir : path.resolve(nodeDir, "..");
  const matchesHostNpm =
    platform === "win32"
      ? path.dirname(npmReal).toLowerCase() === nodeDir.toLowerCase() ||
        npmReal
          .toLowerCase()
          .startsWith(`${path.join(nodeDir, "node_modules").toLowerCase()}${path.sep}`)
      : npmReal.startsWith(`${path.join(nodePrefix, "lib", "node_modules")}${path.sep}`);
  if (!matchesHostNpm) return { hit: false };

  const home =
    [env.HOME, env.USERPROFILE].find((v) => v !== undefined && v.trim().length > 0) ?? homedir();
  const userNpmrc = path.join(path.resolve(home), ".npmrc");
  const pkgParts = packageName.split("/");
  let manifestPath: string;
  let globalNpmrc: string;

  if (platform === "win32") {
    const builtinPath = path.join(nodeDir, "node_modules", "npm", "npmrc");
    let builtinOverrides: string[] = [];
    try {
      const txt = await readFile(builtinPath, "utf8");
      builtinOverrides = txt.split(/\r?\n/).filter((l) => NPMRC_OVERRIDE_RE.test(l));
    } catch (e) {
      if (nodeErrorCode(e) !== "ENOENT") return { hit: false };
    }
    if (builtinOverrides.length === 0) {
      globalNpmrc = path.join(nodeDir, "etc", "npmrc");
      manifestPath = path.join(nodeDir, "node_modules", ...pkgParts, "package.json");
    } else if (builtinOverrides.every((l) => WIN_MSI_PREFIX_RE.test(l)) && appData?.trim()) {
      const appdataPrefix = path.join(appData, "npm");
      globalNpmrc = path.join(appdataPrefix, "etc", "npmrc");
      manifestPath = path.join(appdataPrefix, "node_modules", ...pkgParts, "package.json");
    } else {
      return { hit: false };
    }
  } else {
    if (
      (await hasNpmrcOverride(path.join(nodePrefix, "lib", "node_modules", "npm", "npmrc"))) !==
      "none"
    )
      return { hit: false };
    globalNpmrc = path.join(nodePrefix, "etc", "npmrc");
    manifestPath = path.join(nodePrefix, "lib", "node_modules", ...pkgParts, "package.json");
  }

  for (const rcPath of [userNpmrc, globalNpmrc]) {
    if ((await hasNpmrcOverride(rcPath)) !== "none") return { hit: false };
  }

  try {
    const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string"
      ? { hit: true, version: parsed.version }
      : { hit: false };
  } catch (e) {
    return nodeErrorCode(e) === "ENOENT" ? { hit: true, version: undefined } : { hit: false };
  }
}

export async function detectGlobalPackageVersion(
  packageName: string,
  options: GlobalProbeOptions = {},
): Promise<string | undefined> {
  const platform = options.runtimePlatform ?? process.platform;
  if (options.runCommand === undefined || options.runCommand === defaultProbeRunner) {
    const fast = await fastDetectGlobalPackageVersion(
      packageName,
      options.env ?? process.env,
      platform,
    );
    if (fast.hit) return fast.version;
  }
  const run = options.runCommand ?? defaultProbeRunner;
  const shell = shouldUseWindowsShell(platform, "npm");
  try {
    const res = await run("npm", ["ls", "-g", packageName, "--json", "--depth=0"], {
      ...(options.env === undefined ? {} : { env: options.env }),
      shell,
    });
    return parseGlobalPackageVersion(res.stdout, packageName);
  } catch (e) {
    return parseGlobalPackageVersion(commandStdout(e), packageName);
  }
}

export async function detectShadowingGlobalInstalls(
  options: GlobalProbeOptions = {},
): Promise<DetectedShadowingGlobalInstall[]> {
  const [okfhPath, bootstrapVersion] = await Promise.all([
    findExecutable("okfh", options.env ?? process.env, isShadowingOkfhExecutable),
    detectGlobalPackageVersion("@pumblus/okf-harness", options),
  ]);
  return collectShadowingGlobalInstalls({
    ...(okfhPath ? { executablePath: okfhPath } : {}),
    ...(bootstrapVersion ? { bootstrapVersion } : {}),
  });
}

export type NativeIntegrationId = "claude" | "codex" | "opencode" | "pi" | "hermes" | "openclaw";
export type NativeInstallCommand = { command: string; args: string[] };
export type NativeIntegrationVerificationOutcome = "verified" | "failed" | "unavailable";
export type NativeIntegrationVerificationReason =
  | "integration-verified"
  | "integration-not-installed"
  | "integration-disabled"
  | "integration-identity-mismatch"
  | "integration-errors-reported"
  | "probe-command-unavailable"
  | "probe-command-failed"
  | "probe-output-incompatible";
export type NativeIntegrationProbeResult = { stdout: string; exitCode?: number };
export type NativeIntegrationVerificationResult = {
  outcome: NativeIntegrationVerificationOutcome;
  reason: NativeIntegrationVerificationReason;
  expectedIdentity: string;
  exitCode?: number;
};
export type NativeIntegrationVerificationDefinition = {
  commands: readonly NativeInstallCommand[];
  expectedIdentity: string;
  parse: (
    stdout: readonly string[],
  ) => Pick<NativeIntegrationVerificationResult, "outcome" | "reason">;
};
export type NativeIntegrationProfile = {
  id: NativeIntegrationId;
  label: string;
  command: string;
  supportLevel: "native-supported";
  defaultSelected: boolean;
  nativeInstall: string;
  nativeInstallCommands: readonly NativeInstallCommand[];
  verification: NativeIntegrationVerificationDefinition;
};
export type DetectedShadowingGlobalInstall =
  | { id: "runtime"; label: "Global okfh runtime"; executablePath: string }
  | {
      id: "bootstrap";
      label: "Global bootstrap package";
      packageName: "@pumblus/okf-harness";
      version: string;
    };

export const shadowingGlobalInstallCleanupCommand: NativeInstallCommand = {
  command: "npm",
  args: "uninstall -g @okf-harness/cli @pumblus/okf-harness".split(" "),
};
export const isShadowingOkfhExecutable = (p: string): boolean =>
  !/[\\/]node_modules[\\/]\.bin[\\/]/.test(p);

export function collectShadowingGlobalInstalls(o: {
  executablePath?: string;
  bootstrapVersion?: string;
}): DetectedShadowingGlobalInstall[] {
  const res: DetectedShadowingGlobalInstall[] = [];
  if (o.executablePath)
    res.push({ id: "runtime", label: "Global okfh runtime", executablePath: o.executablePath });
  if (o.bootstrapVersion) {
    res.push({
      id: "bootstrap",
      label: "Global bootstrap package",
      packageName: "@pumblus/okf-harness",
      version: o.bootstrapVersion,
    });
  }
  return res;
}

export function parseGlobalPackageVersion(stdout: string, packageName: string): string | undefined {
  try {
    const deps = (JSON.parse(stdout) as { dependencies?: Record<string, { version?: unknown }> })
      ?.dependencies;
    const ver = deps?.[packageName]?.version;
    return typeof ver === "string" ? ver : undefined;
  } catch {
    return undefined;
  }
}

class BadProbe extends Error {}
const rec = (v: unknown): Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new BadProbe();
  return v as Record<string, unknown>;
};
const jRec = (s: string | undefined) => rec(JSON.parse(s ?? ""));
const jArr = (s: string | undefined): unknown[] => {
  const v = JSON.parse(s ?? "") as unknown;
  if (!Array.isArray(v)) throw new BadProbe();
  return v;
};
const reqArr = (o: Record<string, unknown>, k: string): unknown[] => {
  if (!Array.isArray(o[k])) throw new BadProbe();
  return o[k] as unknown[];
};
const reqStr = (o: Record<string, unknown>, k: string): string => {
  if (typeof o[k] !== "string") throw new BadProbe();
  return o[k] as string;
};
const reqBool = (o: Record<string, unknown>, k: string): boolean => {
  if (typeof o[k] !== "boolean") throw new BadProbe();
  return o[k] as boolean;
};
const ghRepo = (v: unknown): string | undefined =>
  typeof v === "string"
    ? /^(?:(?:https?:\/\/|ssh:\/\/git@)github\.com\/|git@github\.com:)?([^/]+\/[^/]+?)(?:\.git)?$/i
        .exec(v.trim().replace(/\/$/, ""))?.[1]
        ?.toLowerCase()
    : undefined;
const ok = () => ({ outcome: "verified" as const, reason: "integration-verified" as const });
const bad = (
  reason:
    | "integration-not-installed"
    | "integration-disabled"
    | "integration-identity-mismatch"
    | "integration-errors-reported",
) => ({ outcome: "failed" as const, reason });
const nat = (
  id: NativeIntegrationId,
  label: string,
  command: string,
  defaultSelected: boolean,
  nativeInstall: string,
  installArgs: string[],
  verifyArgs: string[],
  expectedIdentity: string,
  parse: NativeIntegrationVerificationDefinition["parse"],
): NativeIntegrationProfile => ({
  id,
  label,
  command,
  supportLevel: "native-supported",
  defaultSelected,
  nativeInstall,
  nativeInstallCommands: installArgs.map((a) => ({ command, args: a.split(" ") })),
  verification: {
    commands: verifyArgs.map((a) => ({ command, args: a.split(" ") })),
    expectedIdentity,
    parse,
  },
});

export const supportedNativeIntegrationProfiles: readonly NativeIntegrationProfile[] = [
  nat(
    "claude",
    "Claude Code",
    "claude",
    true,
    "okf-harness@okf-harness from the Claude Code marketplace",
    ["plugin marketplace add pumblus/okf-harness", "plugin install okf-harness@okf-harness"],
    ["plugin marketplace list --json", "plugin list --json"],
    "GitHub marketplace pumblus/okf-harness with enabled, error-free plugin okf-harness@okf-harness",
    (out) => {
      const mps = jArr(out[0]).map(rec);
      const pls = jArr(out[1]).map(rec);
      for (const m of mps) {
        reqStr(m, "name");
        if (reqStr(m, "source") === "github") reqStr(m, "repo");
      }
      for (const p of pls) reqStr(p, "id") && reqBool(p, "enabled");
      const named = mps.find((m) => m.name === "okf-harness");
      const canonical = mps.find(
        (m) =>
          m.name === "okf-harness" &&
          m.source === "github" &&
          ghRepo(m.repo) === "pumblus/okf-harness",
      );
      const pl = pls.find((p) => p.id === "okf-harness@okf-harness");
      if (!canonical)
        return !named && !pl
          ? bad("integration-not-installed")
          : bad("integration-identity-mismatch");
      if (!pl) return bad("integration-not-installed");
      if (pl.enabled !== true) return bad("integration-disabled");
      if ("errors" in pl) {
        if (!Array.isArray(pl.errors)) throw new BadProbe();
        if (pl.errors.length > 0) return bad("integration-errors-reported");
      }
      if ("error" in pl) {
        if (typeof pl.error !== "string") throw new BadProbe();
        if (pl.error.length > 0) return bad("integration-errors-reported");
      }
      return ok();
    },
  ),
  nat(
    "codex",
    "Codex",
    "codex",
    true,
    "okf-harness@okf-harness from the Codex marketplace",
    [
      "plugin marketplace add pumblus/okf-harness --json",
      "plugin add okf-harness@okf-harness --json",
    ],
    ["plugin list --json"],
    "enabled plugin okf-harness@okf-harness from GitHub marketplace pumblus/okf-harness",
    (out) => {
      const pl = reqArr(jRec(out[0]), "installed")
        .map(rec)
        .find((p) => p.pluginId === "okf-harness@okf-harness");
      if (!pl) return bad("integration-not-installed");
      reqStr(pl, "pluginId");
      const mp = reqStr(pl, "marketplaceName");
      const installed = reqBool(pl, "installed");
      const enabled = reqBool(pl, "enabled");
      const ms = rec(pl.marketplaceSource);
      if (
        mp !== "okf-harness" ||
        reqStr(ms, "sourceType") !== "git" ||
        ghRepo(reqStr(ms, "source")) !== "pumblus/okf-harness"
      ) {
        return bad("integration-identity-mismatch");
      }
      return !installed
        ? bad("integration-not-installed")
        : enabled
          ? ok()
          : bad("integration-disabled");
    },
  ),
  nat(
    "opencode",
    "OpenCode",
    "opencode",
    true,
    "opencode plugin @pumblus/okf-harness --global",
    ["plugin @pumblus/okf-harness --global"],
    ["debug config --pure"],
    "global OpenCode plugin @pumblus/okf-harness",
    (out) => {
      const root = jRec(out[0]);
      const specOf = (v: unknown) => {
        if (typeof v === "string") return v;
        if (Array.isArray(v) && typeof v[0] === "string") return v[0];
        throw new BadProbe();
      };
      if (!reqArr(root, "plugin").map(specOf).includes("@pumblus/okf-harness"))
        return bad("integration-not-installed");
      const origin = reqArr(root, "plugin_origins")
        .map(rec)
        .find((o) => specOf(o.spec) === "@pumblus/okf-harness");
      return origin && reqStr(origin, "scope") === "global"
        ? ok()
        : bad("integration-identity-mismatch");
    },
  ),
  nat(
    "pi",
    "Pi",
    "pi",
    true,
    "pi install npm:@pumblus/okf-harness",
    ["install npm:@pumblus/okf-harness"],
    ["list --no-approve"],
    "user package npm:@pumblus/okf-harness installed under node_modules/@pumblus/okf-harness",
    (out) => {
      const esc = String.fromCharCode(27);
      const text = (out[0] ?? "")
        .replace(new RegExp(`${esc}\\[[0-?]*[ -/]*[@-~]`, "g"), "")
        .replaceAll("\r\n", "\n")
        .trimEnd();
      if (text.trim() === "No packages installed.") return bad("integration-not-installed");
      const lines = text.split("\n");
      let sec: "user" | "project" | undefined;
      let sawSec = false;
      let sawTarget = false;
      for (let i = 0; i < lines.length; i += 1) {
        const line = (lines[i] ?? "").trim();
        if (line === "User packages:" || line === "Project packages:") {
          sec = line.startsWith("User") ? "user" : "project";
          sawSec = true;
        } else if (
          sec === "user" &&
          line.replace(/ \(filtered\)$/, "") === "npm:@pumblus/okf-harness"
        ) {
          sawTarget = true;
          const nextLine = (lines[i + 1] ?? "").trim();
          if (/(?:^|[\\/])node_modules[\\/]@pumblus[\\/]okf-harness[\\/]?$/.test(nextLine))
            return ok();
        }
      }
      if (!sawSec) throw new BadProbe();
      return bad(sawTarget ? "integration-identity-mismatch" : "integration-not-installed");
    },
  ),
  nat(
    "hermes",
    "Hermes Agent",
    "hermes",
    true,
    "pumblus/okf-harness/okf-harness from the Hermes skill tap",
    ["skills tap add pumblus/okf-harness", "skills install pumblus/okf-harness/okf-harness"],
    ["skills snapshot export -", "skills search okf-harness --source github --json"],
    "tap pumblus/okf-harness with installed and discoverable skill pumblus/okf-harness/okf-harness",
    (out) => {
      const snap = jRec(out[0]);
      const skills = reqArr(snap, "skills").map(rec);
      const taps = reqArr(snap, "taps").map(rec);
      const disc = jArr(out[1]).map(rec);
      for (const s of skills) reqStr(s, "identifier");
      for (const t of taps) reqStr(t, "repo");
      for (const d of disc) reqStr(d, "name") && reqStr(d, "identifier");
      const a = taps.some((t) => t.repo === "pumblus/okf-harness");
      const b = skills.some((s) => s.identifier === "pumblus/okf-harness/okf-harness");
      const c = disc.some(
        (d) => d.name === "okf-harness" && d.identifier === "pumblus/okf-harness/okf-harness",
      );
      return !a && !b && !c
        ? bad("integration-not-installed")
        : a && b && c
          ? ok()
          : bad("integration-identity-mismatch");
    },
  ),
  nat(
    "openclaw",
    "OpenClaw",
    "openclaw",
    false,
    "@pumblus/okf-harness from the OpenClaw native skill registry",
    ["skills install @pumblus/okf-harness --global"],
    ["skills info okf-harness --json"],
    "openclaw-managed valid linked ClawHub skill @pumblus/okf-harness",
    (out) => {
      const sk = jRec(out[0]);
      if (sk.error === "not found" || reqStr(sk, "name") !== "okf-harness")
        return bad("integration-not-installed");
      const src = reqStr(sk, "source");
      const ch = rec(sk.clawhub);
      return src === "openclaw-managed" &&
        reqStr(ch, "status") === "linked" &&
        reqBool(ch, "valid") &&
        reqStr(ch, "ownerHandle") === "pumblus" &&
        reqStr(ch, "slug") === "okf-harness"
        ? ok()
        : bad("integration-identity-mismatch");
    },
  ),
];

export function nativeIntegrationProfile(id: NativeIntegrationId): NativeIntegrationProfile {
  const p = supportedNativeIntegrationProfiles.find((e) => e.id === id);
  if (!p) throw new Error(`Unsupported native integration: ${id}`);
  return p;
}

export function verifyNativeIntegration(
  def: NativeIntegrationVerificationDefinition,
  probes: readonly NativeIntegrationProbeResult[],
): NativeIntegrationVerificationResult {
  const unavail = (
    reason: "probe-command-unavailable" | "probe-command-failed" | "probe-output-incompatible",
    exitCode?: number,
  ): NativeIntegrationVerificationResult => ({
    outcome: "unavailable",
    reason,
    expectedIdentity: def.expectedIdentity,
    ...(exitCode === undefined ? {} : { exitCode }),
  });
  for (let i = 0; i < def.commands.length; i += 1) {
    const r = probes[i];
    if (r?.exitCode === undefined) return unavail("probe-command-unavailable");
    if (r.exitCode !== 0) return unavail("probe-command-failed", r.exitCode);
  }
  if (probes.length !== def.commands.length) return unavail("probe-output-incompatible");
  try {
    return { ...def.parse(probes.map((r) => r.stdout)), expectedIdentity: def.expectedIdentity };
  } catch {
    return unavail("probe-output-incompatible");
  }
}

export const agentAdapters = ["claude", "codex"] as const;
export type AgentAdapter = (typeof agentAdapters)[number];
export type AgentInstallTarget = AgentAdapter | "all";
export const bootstrapAgents = ["codex", "claude"] as const;
export type BootstrapAgent = (typeof bootstrapAgents)[number];
export type BootstrapDistribution = BootstrapAgent | "portable";

export const skillName = "okf-harness";
export const skillDescription =
  "One Door workflow for OKF Harness workspaces. Use when the user asks to set up, check, ingest into, reconcile revisions in, answer from, or graph an OKF Harness workspace. Do not use for generic Markdown editing, ordinary repository maintenance, knowledge-base tasks outside an OKF Harness workspace, repository dependency graphs, old workflow-specific skill names, or an `okfh query` command.";
export const referenceTemplatePaths =
  "setup.md check.md ingest.md reconcile.md answer.md graph.md".split(" ");
export const bootstrapReferenceTemplatePaths = "setup.md discovery.md repair.md".split(" ");
export const oldWorkflowSkillNames =
  "okf-harness-init okf-harness-ingest okf-harness-query okf-harness-maintain".split(" ");

export type AdapterProfile = {
  rootGuidancePath: string;
  routePrefix: string;
  routeLabel: string;
  skillRoot: string;
};
export const adapterProfiles: Record<AgentAdapter, AdapterProfile> = {
  claude: {
    rootGuidancePath: "CLAUDE.md",
    routePrefix: "/",
    routeLabel: "Use the project skills for user-facing workflows:",
    skillRoot: ".claude/skills",
  },
  codex: {
    rootGuidancePath: "AGENTS.md",
    routePrefix: "$",
    routeLabel: "Use repo skills for workflows:",
    skillRoot: ".agents/skills",
  },
};

const hostSuffix =
  "Use when the user asks to create, find, select, repair, check, ingest into, reconcile, answer from, or graph an OKF Harness workspace. Do not use for generic Markdown editing, repository maintenance, repository dependency graphs, or non-OKF knowledge-base work.";

const hostRenderProfile = (
  label: string,
  routePrefix: string,
  agentsTarget: BootstrapAgent,
  sessionNoun: string,
) => ({
  compatibility: `Designed for ${label} with local shell and npx access. The Harness runtime is resolved through the launcher.`,
  description: `Unified OKF Harness entrypoint for ${label}. ${hostSuffix}`,
  intentAgent: ` for ${label}`,
  inferSubjects: "the display name, target folder, and current agent",
  agentTargetClause: `The current agent is \`${agentsTarget}\`; use \`--agents ${agentsTarget}\` unless the user explicitly asks for additional clients.`,
  agentsTarget: agentsTarget as string,
  guidanceWrite: `${label} workspace-local guidance created by the runtime's \`init --agents ${agentsTarget}\` operation.`,
  workspaceInvocation: `\`${routePrefix}${skillName}\``,
  freshSession: `a fresh ${label} ${sessionNoun}`,
  repairIntent: `Install or repair ${label} workspace-local guidance for a selected OKF Harness workspace.`,
  repairAgentTargetClause: `Repair only ${label} unless the user explicitly asks for another agent.`,
  repairInvokedGuidance: `${label} workspace-local guidance`,
  currentGuidanceState: `current ${label} guidance`,
  managedGuidance: `${label} workspace guidance`,
  guidanceMissingState: `${label} workspace-local guidance`,
});

export type BootstrapRenderProfile = ReturnType<typeof hostRenderProfile>;
export type BootstrapAgentProfile = BootstrapRenderProfile & {
  label: string;
  command: string;
  routePrefix: string;
  targetDirectoryEnv?: string;
  targetDirectory: string;
  stateDirectoryEnv: string;
  stateDirectory: string;
};

export const bootstrapAgentProfiles: Record<BootstrapAgent, BootstrapAgentProfile> = {
  codex: {
    command: "codex",
    label: "Codex",
    routePrefix: "$",
    targetDirectory: ".agents",
    stateDirectoryEnv: "CODEX_HOME",
    stateDirectory: ".codex",
    ...hostRenderProfile("Codex", "$", "codex", "thread"),
  },
  claude: {
    command: "claude",
    label: "Claude Code",
    routePrefix: "/",
    targetDirectoryEnv: "CLAUDE_CONFIG_DIR",
    targetDirectory: ".claude",
    stateDirectoryEnv: "CLAUDE_CONFIG_DIR",
    stateDirectory: ".claude",
    ...hostRenderProfile("Claude Code", "/", "claude", "session"),
  },
};

const portableBootstrapProfile: BootstrapRenderProfile = {
  compatibility:
    "Designed for any client that loads Agent Skills and can run local shell commands with npx access. The Harness runtime is resolved through the launcher.",
  description: `Unified OKF Harness entrypoint. ${hostSuffix}`,
  intentAgent: "",
  inferSubjects: "the display name and target folder",
  agentTargetClause:
    "Set the agent target from **self-report** alone — the client you know yourself to be. Claude Code: `--agents claude`. Codex: `--agents codex`. Any other client: `--agents none`, which creates the workspace without workspace-local guidance and leaves the repair route to add it later.",
  agentsTarget: "<agent-target>",
  guidanceWrite:
    "Workspace-local guidance created by the runtime's `init --agents <agent-target>` operation, when the agent target is not `none`.",
  workspaceInvocation: "the okf-harness skill",
  freshSession: "a fresh session",
  repairIntent:
    "Install or repair workspace-local guidance for the current agent in a selected OKF Harness workspace.",
  repairAgentTargetClause:
    "Set the agent target from **self-report** alone — the client you know yourself to be. Claude Code: repair `claude`. Codex: repair `codex`. Any other client has no managed guidance target: report that, and continue with the daily routes through the launcher.\n- Repair the self-reported agent only, and add another agent when the user names it.",
  repairInvokedGuidance: "the current agent's workspace-local guidance",
  currentGuidanceState: "current guidance for the agent target",
  managedGuidance: "workspace guidance for the agent target",
  guidanceMissingState: "workspace-local guidance for the current agent",
};

export const bootstrapDistributionProfile = (d: BootstrapDistribution): BootstrapRenderProfile =>
  d === "portable" ? portableBootstrapProfile : bootstrapAgentProfiles[d];
