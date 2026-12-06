import { existsSync, readdirSync, readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import type {
  DetectedShadowingGlobalInstall,
  NativeInstallCommand,
  NativeIntegrationId,
  NativeIntegrationProfile,
  NativeIntegrationVerificationResult,
  ProbeRunner,
} from "@okf-harness/agent-pack";
import * as pack from "@okf-harness/agent-pack";
import {
  type ConfigIssue,
  readWorkspaceConfig,
  resolveWorkspaceRoot,
  WorkspaceResolutionError,
} from "@okf-harness/core";

export const packageInfo = { name: "@okf-harness/setup", role: "setup" } as const;
export type PackageInfo = typeof packageInfo;
export type SetupAgentId = NativeIntegrationId;
export type SetupIo = {
  writeOut: (c: string) => void;
  writeErr: (c: string) => void;
  readLine?: (prompt: string) => Promise<string | null>;
};
export type SetupCommandResult = Awaited<ReturnType<ProbeRunner>>;
export type RunSetupCommand = (
  command: string,
  args: string[],
  options: { cwd?: string | undefined; env: NodeJS.ProcessEnv; shell?: boolean | undefined },
) => Promise<SetupCommandResult>;
export type SetupNativeInstallCommand = NativeInstallCommand;
export type SetupShadowingInstallPlan = DetectedShadowingGlobalInstall;
export type RunSetupOptions = {
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  runtimePlatform?: NodeJS.Platform | string;
  runCommand?: RunSetupCommand;
};
export type RuntimeInvocation = { command: "npx"; args: string[] };
export type RuntimeLauncherOutcome =
  | { code: "DELEGATED"; workspaceRoot: string; invocation: RuntimeInvocation }
  | { code: "RUNTIME_PIN_MISSING"; workspaceRoot: string; adoptCommand: RuntimeInvocation }
  | { code: "CONFIG_INVALID"; workspaceRoot: string; issues: ConfigIssue[] }
  | { code: "WORKSPACE_NOT_FOUND"; startDir: string }
  | { code: "RUNTIME_EXECUTION_FAILED"; workspaceRoot: string; invocation: RuntimeInvocation };
export type SetupRunResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  outcome?: RuntimeLauncherOutcome;
};

type SetupArgs = {
  cleanupOnly: boolean;
  dryRun: boolean;
  verifyRemote: boolean;
  yes: boolean;
  explicitAgents?: Set<SetupAgentId>;
};
class SetupAbortedError extends Error {}

const pkgJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
};
const packageVersion = pkgJson.version;
const runtimePackageName = "@okf-harness/cli";
const runtimeStartMarker = "\u001eOKFH_RUNTIME_STARTED\u001e";
const runtimeWrapperSource = `const{spawn}=require("node:child_process"),{existsSync,readFileSync}=require("node:fs"),path=require("node:path"),spec=process.argv[1],args=process.argv.slice(2);let bin;for(const d of(process.env.PATH??"").split(path.delimiter)){const r=path.resolve(d,"..","@okf-harness","cli"),m=path.join(r,"package.json");if(!existsSync(m))continue;const j=JSON.parse(readFileSync(m,"utf8"));if(j.name+"@"+j.version!==spec)continue;const b=typeof j.bin==="string"?j.bin:j.bin?.okfh;if(typeof b==="string"){const c=path.resolve(r,b);if(existsSync(c)){bin=c;break;}}}if(!bin){process.stderr.write("Could not resolve the pinned okfh runtime.\\n");process.exit(1);}const ch=spawn(process.execPath,[bin,...args],{env:process.env,stdio:"inherit"});ch.on("spawn",()=>process.stderr.write(${JSON.stringify(runtimeStartMarker)}));ch.on("error",(e)=>{process.stderr.write(String(e)+"\\n");process.exitCode=1;});ch.on("exit",(c)=>{process.exitCode=c??1;});`;
const localRuntimeBinCache = new Map<string, string>();
const cmdStr = (c: { command: string; args: string[] }): string => [c.command, ...c.args].join(" ");
const npxInvoke = (flags: string[], ver: string, tail: string[]): RuntimeInvocation => ({
  command: "npx",
  args: [...flags, "--package", `${runtimePackageName}@${ver}`, "okfh", ...tail],
});
const runCommandDefault: RunSetupCommand = (cmd, args, opts) =>
  pack.defaultProbeRunner(cmd, args, opts);
const runProbe =
  (runCommand: RunSetupCommand, env: NodeJS.ProcessEnv): ProbeRunner =>
  (cmd, args, opts) =>
    runCommand(cmd, args, {
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      env,
      shell: opts.shell,
    });
const shadowProbe = (
  runCommand: RunSetupCommand,
  env: NodeJS.ProcessEnv,
): ProbeRunner | undefined =>
  runCommand === runCommandDefault ? undefined : runProbe(runCommand, env);
const readLineFromStdin = (prompt: string): Promise<string | null> => {
  if (process.stdin.readableEnded || process.stdin.destroyed) return Promise.resolve(null);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ac = new AbortController();
  const onClose = () => ac.abort();
  rl.once("close", onClose);
  return rl
    .question(prompt, { signal: ac.signal })
    .catch((e: unknown) => {
      if (ac.signal.aborted || pack.nodeErrorCode(e) === "ABORT_ERR") return null;
      throw e;
    })
    .finally(() => {
      rl.off("close", onClose);
      rl.close();
    });
};

export async function runSetup(
  argv: string[] = process.argv,
  io: SetupIo = {
    writeOut: (c) => process.stdout.write(c),
    writeErr: (c) => process.stderr.write(c),
    readLine: readLineFromStdin,
  },
  options: RunSetupOptions = {},
): Promise<SetupRunResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const writeOut = (c: string) => {
    stdout.push(c);
    io.writeOut(c);
  };
  const writeErr = (c: string) => {
    stderr.push(c);
    io.writeErr(c);
  };

  const parsed = parseCommandArgs(argv.slice(2));
  if ("error" in parsed) {
    writeErr(`${parsed.error}\n`);
    return { exitCode: 1, stdout: stdout.join(""), stderr: stderr.join("") };
  }
  const env = options.env ?? process.env;
  const runtimePlatform = options.runtimePlatform ?? process.platform;
  const nodeVersion = options.nodeVersion ?? process.version;
  const nodeMajor = Number.parseInt(/^v?(\d+)(?:\.|$)/.exec(nodeVersion)?.[1] ?? "", 10);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
    writeErr(
      "OKF Harness setup requires Node.js 22 or newer. Download Node.js from https://nodejs.org.\n",
    );
    return { exitCode: 1, stdout: stdout.join(""), stderr: stderr.join("") };
  }

  if (parsed.kind === "launch") {
    const runCommand =
      options.runCommand ??
      ((c, a, o) => runRuntimeLauncherCommandDefault(c, a, o, runtimePlatform));
    return launchRuntime(parsed.args, { env, runCommand, writeErr, writeOut });
  }

  const runCommand = options.runCommand ?? runCommandDefault;
  const setupArgs = parsed.args;
  const plan = await createSetupPlan({
    ...setupArgs,
    env,
    nodeVersion,
    runCommand,
    runtimePlatform,
  });
  writeOut(renderSetupPlan(plan));

  let exitCode = 0;
  if (!setupArgs.dryRun) {
    const ctx = {
      env,
      io: { ...io, writeOut, writeErr },
      parsed: setupArgs,
      plan,
      runCommand,
      runtimePlatform,
    };
    try {
      exitCode = Math.max(
        await clearShadowingGlobalInstalls(ctx),
        await installSelectedNativeIntegrations(ctx),
      );
    } catch (e) {
      if (!(e instanceof SetupAbortedError)) throw e;
      writeErr(
        "Setup confirmation aborted: stdin is closed or non-interactive. Re-run in an interactive terminal or pass --yes for non-interactive setup.\n",
      );
      exitCode = 1;
    }
  }
  return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
}

const NEXT_WS_LAUNCH = ["Run from inside an OKF Harness workspace or pass --workspace <path>."];

async function launchRuntime(
  parsed: { workspaceRoot?: string; runtimeArgs: string[] },
  options: {
    env: NodeJS.ProcessEnv;
    runCommand: RunSetupCommand;
    writeErr: (c: string) => void;
    writeOut: (c: string) => void;
  },
): Promise<SetupRunResult> {
  const fail = (
    outcome: Exclude<RuntimeLauncherOutcome, { code: "DELEGATED" }>,
    workspace: string | null,
    message: string,
    data?: Record<string, unknown>,
    details?: Record<string, unknown>,
    exitCode = 1,
    next: string[] = [],
  ): SetupRunResult => {
    const error = { code: outcome.code, message, ...(details === undefined ? {} : { details }) };
    const envp = {
      ok: false,
      command: "launch",
      workspace,
      data: { outcome: outcome.code, ...data },
      warnings: [],
      error,
      next,
    };
    const stderr = `${JSON.stringify(envp)}\n`;
    options.writeErr(stderr);
    return { exitCode, stdout: "", stderr, outcome };
  };

  let workspaceRoot: string;
  try {
    workspaceRoot = await resolveWorkspaceRoot({
      workspaceRoot: parsed.workspaceRoot,
      startDir: options.env.PWD,
    });
  } catch (e) {
    const startDir =
      e instanceof WorkspaceResolutionError
        ? e.startDir
        : path.resolve(parsed.workspaceRoot ?? options.env.PWD ?? process.cwd());
    const msg = e instanceof Error ? e.message : "Workspace resolution failed.";
    return fail(
      { code: "WORKSPACE_NOT_FOUND", startDir },
      null,
      msg,
      { startDir },
      undefined,
      1,
      NEXT_WS_LAUNCH,
    );
  }

  try {
    await access(path.join(workspaceRoot, "okfh.config.yaml"));
  } catch (e) {
    const code = pack.nodeErrorCode(e);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return fail(
        { code: "WORKSPACE_NOT_FOUND", startDir: workspaceRoot },
        null,
        "Could not find okfh.config.yaml in the requested workspace.",
        { startDir: workspaceRoot },
        undefined,
        1,
        NEXT_WS_LAUNCH,
      );
    }
  }

  const config = await readWorkspaceConfig(workspaceRoot);
  if (!config.ok) {
    const out = { code: "CONFIG_INVALID" as const, workspaceRoot, issues: config.issues };
    return fail(out, workspaceRoot, "Workspace config is invalid.", { issues: config.issues });
  }
  if (!config.config.runtime) {
    const adoptCommand = npxInvoke(["--yes"], packageVersion, [
      "adopt-runtime",
      "--workspace",
      workspaceRoot,
      "--json",
    ]);
    return fail(
      { code: "RUNTIME_PIN_MISSING", workspaceRoot, adoptCommand },
      workspaceRoot,
      "Workspace runtime pin is missing.",
      { adoptCommand },
      undefined,
      1,
      ["Run data.adoptCommand, then retry launch."],
    );
  }

  const invocation = npxInvoke(
    ["--loglevel=silent", "--yes"],
    config.config.runtime.version,
    parsed.runtimeArgs,
  );
  let result: SetupCommandResult;
  try {
    result = await options.runCommand(invocation.command, invocation.args, {
      cwd: workspaceRoot,
      env: options.env,
      shell: false,
    });
  } catch (e) {
    const exitCode = pack.commandExitCode(e);
    if (
      exitCode === undefined ||
      (e as { runtimeStarted?: unknown } | null)?.runtimeStarted !== true
    ) {
      return fail(
        { code: "RUNTIME_EXECUTION_FAILED", workspaceRoot, invocation },
        workspaceRoot,
        "Pinned runtime could not be fetched or executed.",
        { attemptedInvocation: invocation },
        { cause: pack.commandErrorDetails(e) },
        exitCode ?? 1,
      );
    }
    result = { exitCode, stdout: pack.commandStdout(e), stderr: pack.commandStderr(e) };
  }
  options.writeOut(result.stdout);
  options.writeErr(result.stderr);
  return {
    exitCode: result.exitCode ?? 0,
    stdout: result.stdout,
    stderr: result.stderr,
    outcome: { code: "DELEGATED", workspaceRoot, invocation },
  };
}

async function createSetupPlan(
  options: SetupArgs & {
    env: NodeJS.ProcessEnv;
    nodeVersion: string;
    runCommand: RunSetupCommand;
    runtimePlatform: NodeJS.Platform | string;
  },
) {
  const agents = await Promise.all(
    pack.supportedNativeIntegrationProfiles.map(async (p) => {
      const executablePath = await pack.findExecutable(p.command, options.env);
      const detected = executablePath !== undefined;
      const selected =
        !options.cleanupOnly &&
        detected &&
        (options.explicitAgents ? options.explicitAgents.has(p.id) : p.defaultSelected);
      return {
        id: p.id,
        label: p.label,
        supportLevel: p.supportLevel,
        detected,
        selected,
        optIn: !p.defaultSelected,
        command: p.command,
        nativeInstall: p.nativeInstall,
        nativeInstallCommands: p.nativeInstallCommands,
        verificationCommands: p.verification.commands,
        expectedIdentity: p.verification.expectedIdentity,
        installLaterCommand: `npx @okf-harness/setup@latest --agents ${p.id}`,
        ...(executablePath === undefined ? {} : { executablePath }),
      };
    }),
  );
  const [gitPath, shadowingInstalls] = await Promise.all([
    pack.findExecutable("git", options.env),
    pack.detectShadowingGlobalInstalls({
      ...options,
      runCommand: shadowProbe(options.runCommand, options.env),
    }),
  ]);
  const warnings =
    gitPath === undefined
      ? [
          "Warning: workspace recovery dependency is unavailable, but native integration planning can continue.",
        ]
      : [];
  return {
    setupVersion: packageVersion,
    nodeVersion: options.nodeVersion,
    cleanupOnly: options.cleanupOnly,
    dryRun: options.dryRun,
    verifyRemote: options.verifyRemote,
    yes: options.yes,
    warnings,
    shadowingInstalls,
    agents,
  };
}
export type SetupPlan = Awaited<ReturnType<typeof createSetupPlan>>;
export type SetupAgentPlan = SetupPlan["agents"][number];

function renderSetupPlan(plan: SetupPlan): string {
  const lines = [
    "OKF Harness Setup plan",
    `Resolved setup version: ${plan.setupVersion}`,
    `Node.js: ${plan.nodeVersion} (meets >=22)`,
    plan.dryRun
      ? "Dry run: no network checks or filesystem writes."
      : "Plan: no filesystem writes until installation is confirmed.",
    plan.verifyRemote
      ? "Remote checks: requested with --verify-remote; reserved for explicit availability checks and not implied by dry-run."
      : "Remote checks: not requested.",
    "",
    "Removals",
    ...(plan.shadowingInstalls.length === 0
      ? ["- None"]
      : [
          ...plan.shadowingInstalls.map(
            (i) =>
              `- Remove ${i.label}: ${i.id === "runtime" ? i.executablePath : `${i.packageName}${i.version === undefined ? "" : `@${i.version}`}`}`,
          ),
          `  Clearing command: ${cmdStr(pack.shadowingGlobalInstallCleanupCommand)}`,
        ]),
    ...(plan.cleanupOnly ? ["", "Cleanup only: agent integrations are not selected."] : []),
    ...(plan.warnings.length > 0 ? ["", "Warnings", ...plan.warnings.map((w) => `- ${w}`)] : []),
    "",
    "Detected install choices",
  ];
  const detected = plan.agents.filter((a) => a.detected);
  if (detected.length === 0) lines.push("- None");
  else {
    for (const a of detected) {
      const st = a.selected ? "selected" : a.optIn ? "opt-in" : "available";
      lines.push(
        `${a.selected ? "[x]" : "[ ]"} ${a.label} - ${a.supportLevel} - detected - ${st}`,
        "  Native install commands:",
        ...a.nativeInstallCommands.map((c) => `  - ${cmdStr(c)}`),
        "  Verification commands:",
        ...a.verificationCommands.map((c) => `  - ${cmdStr(c)}`),
        `  Expected identity: ${a.expectedIdentity}`,
        ...(a.id === "openclaw"
          ? ["  Safety note: OpenClaw requires explicit opt-in before installation."]
          : []),
      );
    }
  }
  const undetected = plan.agents.filter((a) => !a.detected);
  lines.push(
    "",
    "Install later",
    ...(undetected.length === 0
      ? ["- None"]
      : undetected.map((a) => `${a.label}: ${a.installLaterCommand}`)),
  );
  return `${lines.join("\n")}\n`;
}

type SetupExecContext = {
  env: NodeJS.ProcessEnv;
  io: Required<Pick<SetupIo, "writeOut" | "writeErr">> & Pick<SetupIo, "readLine">;
  parsed: SetupArgs;
  plan: SetupPlan;
  runCommand: RunSetupCommand;
  runtimePlatform: NodeJS.Platform | string;
};

async function clearShadowingGlobalInstalls(options: SetupExecContext): Promise<number> {
  if (options.plan.shadowingInstalls.length === 0) return 0;
  const cmd = pack.shadowingGlobalInstallCleanupCommand;
  const writeRem = (xs: SetupShadowingInstallPlan[]) =>
    options.io.writeOut(
      `Shadowing global installs remaining:\n${xs.map((i) => `- ${i.label}\n`).join("")}Clear with: ${cmdStr(cmd)}\n`,
    );
  if (
    !options.parsed.yes &&
    !(await confirmYes(options.io, "Remove shadowing global installs? [Y/n] "))
  ) {
    options.io.writeOut("Shadowing global install removal skipped.\n");
    writeRem(options.plan.shadowingInstalls);
    return 0;
  }
  options.io.writeOut(`Removing shadowing global installs: ${cmdStr(cmd)}\n`);
  let exitCode = 0;
  try {
    await options.runCommand(cmd.command, cmd.args, {
      env: options.env,
      shell: pack.shouldUseWindowsShell(options.runtimePlatform, cmd.command),
    });
  } catch (e) {
    exitCode = 1;
    const details = pack.commandErrorDetails(e);
    options.io.writeErr(
      `Shadowing global install removal failed: ${cmdStr(cmd)}\n${details ? `Details: ${details}\n` : ""}`,
    );
    if (/eacces|eperm|permission denied/i.test(details)) {
      options.io.writeErr(
        `Next: Use a user-writable npm global prefix, then run ${cmdStr(cmd)} yourself.\n`,
      );
    }
  }
  const remaining = await pack.detectShadowingGlobalInstalls({
    ...options,
    runCommand: shadowProbe(options.runCommand, options.env),
  });
  if (remaining.length === 0) options.io.writeOut("Shadowing global install cleanup verified.\n");
  else {
    writeRem(remaining);
    exitCode = 1;
  }
  return exitCode;
}

async function installSelectedNativeIntegrations(options: SetupExecContext): Promise<number> {
  const agents = options.plan.agents.filter((a) => a.selected);
  if (agents.length === 0) return 0;
  const out = options.io.writeOut;
  if (!options.parsed.yes && agents.some((a) => a.id === "openclaw")) {
    out(
      "OpenClaw safety note: install only native skills you trust; review them before enabling.\n",
    );
  }
  if (
    !options.parsed.yes &&
    !(await confirmYes(options.io, "Install selected native integrations? [Y/n] "))
  ) {
    out("Native integration installation skipped.\n");
    return 0;
  }

  const completed: SetupAgentPlan[] = [];
  const failures: Array<{
    agent: SetupAgentPlan;
    command: SetupNativeInstallCommand;
    done: SetupNativeInstallCommand[];
  }> = [];
  const verifications: Array<{
    agent: SetupAgentPlan;
    result: NativeIntegrationVerificationResult;
  }> = [];
  const failMsg = (agent: SetupAgentPlan, cmd: SetupNativeInstallCommand, code?: number) =>
    options.io.writeErr(
      `Native install warning: ${agent.label}\nCommand: ${cmdStr(cmd)}\nReason: install-command-failed\n${code === undefined ? "" : `Exit code: ${code}\n`}`,
    );

  for (const agent of agents) {
    let failed = false;
    const done: SetupNativeInstallCommand[] = [];
    for (const cmd of agent.nativeInstallCommands) {
      out(`Installing ${agent.label}: ${cmdStr(cmd)}\n`);
      const inv = pack.windowsShellInvocation(
        cmd.command,
        agent.executablePath,
        options.runtimePlatform,
      );
      try {
        const res = await options.runCommand(inv.command, cmd.args, {
          ...(inv.cwd === undefined ? {} : { cwd: inv.cwd }),
          env: options.env,
          shell: inv.shell,
        });
        const code = res.exitCode ?? 0;
        if (code !== 0) {
          failed = true;
          failures.push({ agent, command: cmd, done });
          failMsg(agent, cmd, code);
          break;
        }
        done.push(cmd);
      } catch (e) {
        failed = true;
        failures.push({ agent, command: cmd, done });
        failMsg(agent, cmd, pack.commandExitCode(e));
        break;
      }
    }
    if (!failed) completed.push(agent);
    const def = pack.nativeIntegrationProfile(agent.id).verification;
    const probes = await pack.probeCommands(
      def.commands,
      runProbe(options.runCommand, options.env),
      {
        env: options.env,
        invocation: (c) =>
          pack.windowsShellInvocation(c, agent.executablePath, options.runtimePlatform),
        onProbe: (c) => out(`Verifying ${agent.label}: ${cmdStr(c)}\n`),
      },
    );
    verifications.push({ agent, result: pack.verifyNativeIntegration(def, probes) });
  }

  const okNames = completed.length === 0 ? "None" : completed.map((a) => a.label).join(", ");
  out(`Install results\nInstall commands completed without errors: ${okNames}\n`);
  if (failures.length === 0) out("Install command warnings: None\n");
  else {
    out("Install command warnings:\n");
    for (const f of failures) {
      out(`- ${f.agent.label} failed at ${cmdStr(f.command)}\n`);
      if (f.done.length > 0)
        out(`  Completed before failure:\n${f.done.map((c) => `  - ${cmdStr(c)}\n`).join("")}`);
      const retry = f.agent.nativeInstallCommands.slice(f.done.length);
      out(`  Retry from failed command:\n${retry.map((c) => `  - ${cmdStr(c)}\n`).join("")}`);
    }
  }
  out("Native integration verification\n");
  for (const { agent, result } of verifications) {
    const probes = agent.verificationCommands.map((c) => `  Probe: ${cmdStr(c)}\n`).join("");
    const codeLine = result.exitCode === undefined ? "" : `  Exit code: ${result.exitCode}\n`;
    out(
      `- ${agent.label}: ${result.outcome}\n${probes}  Reason: ${result.reason}\n  Expected identity: ${result.expectedIdentity}\n${codeLine}`,
    );
    if (result.outcome === "unavailable")
      out(`  Next: Update ${agent.label} and retry setup; the listed probe must be supported.\n`);
    else if (result.outcome === "failed")
      out("  Next: Retry the listed native install commands, then rerun setup.\n");
  }
  return verifications.every(({ result }) => result.outcome === "verified") ? 0 : 1;
}

const confirmYes = async (io: SetupIo, prompt: string): Promise<boolean> => {
  if (!io.readLine) throw new SetupAbortedError();
  let raw: string | null | undefined;
  try {
    raw = await io.readLine(prompt);
  } catch {
    throw new SetupAbortedError();
  }
  if (typeof raw !== "string") throw new SetupAbortedError();
  const a = raw.trim().toLowerCase();
  return a === "" || a === "y" || a === "yes";
};

function resolveLocalPinnedRuntimeBin(
  packageSpec: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const key = `${packageSpec}\0${env.PATH ?? ""}\0${env.npm_config_cache ?? ""}\0${env.HOME ?? ""}`;
  const cached = localRuntimeBinCache.get(key);
  if (cached && existsSync(cached)) return cached;

  const chk = (pkgRoot: string): string | undefined => {
    const mp = path.join(pkgRoot, "package.json");
    if (!existsSync(mp)) return undefined;
    try {
      const m = JSON.parse(readFileSync(mp, "utf8")) as {
        name?: string;
        version?: string;
        bin?: string | { okfh?: string };
      };
      if (`${m.name}@${m.version}` !== packageSpec) return undefined;
      const b = typeof m.bin === "string" ? m.bin : m.bin?.okfh;
      const c = typeof b === "string" ? path.resolve(pkgRoot, b) : undefined;
      return c && existsSync(c) ? c : undefined;
    } catch {
      return undefined;
    }
  };

  for (const dir of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const hit =
      chk(path.resolve(dir, "..", "@okf-harness", "cli")) ??
      chk(path.resolve(dir, "..", "lib", "node_modules", "@okf-harness", "cli"));
    if (hit) {
      localRuntimeBinCache.set(key, hit);
      return hit;
    }
  }
  const cacheRoots = [
    env.npm_config_cache ? path.join(env.npm_config_cache, "_npx") : undefined,
    env.HOME ? path.join(env.HOME, ".npm", "_npx") : undefined,
    env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "npm-cache", "_npx") : undefined,
  ].filter((d): d is string => Boolean(d && existsSync(d)));
  for (const root of cacheRoots) {
    try {
      for (const entry of readdirSync(root)) {
        const hit = chk(path.join(root, entry, "node_modules", "@okf-harness", "cli"));
        if (hit) {
          localRuntimeBinCache.set(key, hit);
          return hit;
        }
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

async function runRuntimeLauncherCommandDefault(
  command: string,
  args: string[],
  options: Parameters<RunSetupCommand>[2],
  runtimePlatform: NodeJS.Platform | string,
): Promise<SetupCommandResult> {
  if (command !== "npx") return runCommandDefault(command, args, { ...options, shell: false });
  const okfhIdx = args.indexOf("okfh");
  const pkgIdx = args.indexOf("--package");
  const spec = args[pkgIdx + 1];
  if (okfhIdx === -1 || pkgIdx === -1 || !spec)
    throw new Error("Pinned runtime invocation is incomplete.");

  const runtimeArgs = args.slice(okfhIdx + 1);
  const localBin = resolveLocalPinnedRuntimeBin(spec, options.env);
  if (localBin) {
    try {
      return await runCommandDefault(process.execPath, [localBin, ...runtimeArgs], {
        ...options,
        shell: false,
      });
    } catch (e) {
      if (pack.commandExitCode(e) !== undefined) {
        const err = e instanceof Error ? e : new Error(String(e));
        throw Object.assign(err, { runtimeStarted: true });
      }
      throw e;
    }
  }

  const wrapped = [
    ...args.slice(0, okfhIdx),
    "--",
    "node",
    "-e",
    runtimeWrapperSource,
    spec,
    ...runtimeArgs,
  ];
  let exe = command;
  let execArgs = wrapped;
  if (runtimePlatform === "win32") {
    const npx = await pack.findExecutable(command, options.env);
    if (!npx) throw new Error("Could not find npx on PATH.");
    const npxCli = path.join(path.dirname(npx), "node_modules", "npm", "bin", "npx-cli.js");
    await access(npxCli).catch(() => {
      throw new Error(`Could not resolve the npx CLI from ${npx}.`);
    });
    exe = process.execPath;
    execArgs = [npxCli, ...wrapped];
  }

  try {
    const res = await runCommandDefault(exe, execArgs, { ...options, shell: false });
    const idx = res.stderr.indexOf(runtimeStartMarker);
    if (idx === -1) throw new Error("Pinned runtime did not start.");
    return { ...res, stderr: res.stderr.slice(idx + runtimeStartMarker.length) };
  } catch (e) {
    const stderr = pack.commandStderr(e);
    const idx = stderr.indexOf(runtimeStartMarker);
    if (idx === -1) throw e;
    const err = e instanceof Error ? e : new Error(String(e));
    throw Object.assign(err, {
      runtimeStarted: true,
      stderr: stderr.slice(idx + runtimeStartMarker.length),
    });
  }
}

function parseCommandArgs(
  args: string[],
):
  | { kind: "launch"; args: { workspaceRoot?: string; runtimeArgs: string[] } }
  | { kind: "setup"; args: SetupArgs }
  | { error: string } {
  if (args[0] === "launch") {
    let workspaceRoot: string | undefined;
    const rest = args.slice(1);
    const okLaunch = (runtimeArgs: string[]) =>
      runtimeArgs.length === 0
        ? { error: "launch requires runtime arguments." }
        : {
            kind: "launch" as const,
            args: { ...(workspaceRoot ? { workspaceRoot } : {}), runtimeArgs },
          };
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === "--") return okLaunch(rest.slice(i + 1));
      if (arg === "--workspace") {
        workspaceRoot = rest[++i];
        if (!workspaceRoot) return { error: "--workspace requires a value." };
        continue;
      }
      if (arg?.startsWith("--workspace=")) {
        workspaceRoot = arg.slice("--workspace=".length);
        if (!workspaceRoot) return { error: "--workspace requires a value." };
        continue;
      }
      return okLaunch(rest.slice(i));
    }
    return { error: "launch requires runtime arguments." };
  }

  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args,
      allowPositionals: false,
      options: {
        "dry-run": { type: "boolean" },
        "runtime-only": { type: "boolean" },
        "verify-remote": { type: "boolean" },
        yes: { type: "boolean" },
        agents: { type: "string" },
      },
    }));
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Invalid setup options." };
  }
  let explicitAgents: Set<SetupAgentId> | undefined;
  const rawAgents = typeof values.agents === "string" ? values.agents : undefined;
  if (rawAgents !== undefined && rawAgents !== "auto") {
    const agents = new Set<SetupAgentId>();
    const validIds = new Set<string>(
      pack.supportedNativeIntegrationProfiles.map((p: NativeIntegrationProfile) => p.id),
    );
    for (const val of rawAgents.split(",").map((s) => s.trim())) {
      if (!validIds.has(val))
        return {
          error: "Setup agents must be: auto, claude, codex, opencode, pi, hermes, openclaw.",
        };
      agents.add(val as SetupAgentId);
    }
    explicitAgents = agents;
  }
  return {
    kind: "setup",
    args: {
      cleanupOnly: values["runtime-only"] === true,
      dryRun: values["dry-run"] === true,
      verifyRemote: values["verify-remote"] === true,
      yes: values.yes === true,
      ...(explicitAgents ? { explicitAgents } : {}),
    },
  };
}
