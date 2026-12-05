import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentAdapter, AgentInstallTarget } from "@okf-harness/agent-pack";
import * as pack from "@okf-harness/agent-pack";
import * as core from "@okf-harness/core";

export type CliIo = { writeOut: (chunk: string) => void; writeErr: (chunk: string) => void };
export type JsonEnvelope = {
  ok: boolean;
  command: string;
  workspace?: string | null;
  data: unknown;
  warnings: Array<{ code: string; message: string }>;
  next: string[];
  error?: { code: string; message: string; details?: Record<string, unknown> };
};

export class CliUsageError extends Error {
  constructor(
    readonly exitCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CliUsageError";
  }
}
const usageErr = (code: string, msg: string, exit = 1) => new CliUsageError(exit, code, msg);

type ArgSpec = { name: string; required: boolean };
type OptSpec = {
  flags: string;
  propName: string;
  expectsValue: boolean;
  required: boolean;
  parse?: ((value: string) => unknown) | undefined;
};
type ActionHandler = (args: string[], options: Record<string, unknown>) => Promise<void> | void;

class CliCommandBuilder {
  readonly nameStr: string;
  readonly args: ArgSpec[];
  readonly options = new Map<string, OptSpec>();
  desc = "";
  handler: ActionHandler = () => {};

  constructor(template: string) {
    const parts = template.trim().split(/\s+/);
    this.nameStr = parts[0] ?? "";
    this.args = parts
      .slice(1)
      .map((tok) => ({ name: tok.slice(1, -1), required: tok.startsWith("<") }));
  }
  name = (): string => this.nameStr;
  description = (text: string): this => {
    this.desc = text;
    return this;
  };
  storeOptionsAsProperties = (_val = false): this => this;
  option = (flags: string, _d: string, parse?: (v: string) => unknown): this =>
    this.addOpt(flags, false, parse);
  requiredOption = (flags: string, _d: string, parse?: (v: string) => unknown): this =>
    this.addOpt(flags, true, parse);
  action = (fn: ActionHandler): this => {
    this.handler = fn;
    return this;
  };
  private addOpt(flags: string, required: boolean, parse?: (value: string) => unknown): this {
    const longFlag = flags.trim().split(/[\s,]+/)[0] ?? flags.trim();
    const propName = longFlag
      .replace(/^--/, "")
      .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
    const expectsValue = flags.includes("<") || flags.includes("[");
    this.options.set(longFlag, { flags, propName, expectsValue, required, parse });
    return this;
  }
}

const GLOBAL_VALUE_FLAGS = new Set(
  "--workspace --name --agents --limit --budget --max-chars --section --section-id --offset --judgment --note".split(
    " ",
  ),
);

export class CliProgram {
  private readonly commands = new Map<string, CliCommandBuilder>();
  private progName = "okfh";
  private progDesc = "";

  name(n: string): this {
    this.progName = n;
    return this;
  }
  description(d: string): this {
    this.progDesc = d;
    return this;
  }
  exitOverride(): this {
    return this;
  }
  command(template: string): CliCommandBuilder {
    const cmd = new CliCommandBuilder(template);
    this.commands.set(cmd.nameStr, cmd);
    return cmd;
  }

  async parseAsync(argv: string[], io?: CliIo): Promise<void> {
    const raw = argv.slice(2);
    const dd = raw.indexOf("--");
    const preDash = dd === -1 ? raw : raw.slice(0, dd);
    if (raw.length === 0 || preDash.includes("--help") || preDash.includes("-h")) {
      const rows = [...this.commands.values()].map((c) => `  ${c.nameStr.padEnd(16)} ${c.desc}`);
      io?.writeOut(
        `Usage: ${this.progName} <command> [options]\n\n${this.progDesc}\n\nCommands:\n${rows.join("\n")}\n`,
      );
      return;
    }

    let cmdIdx = -1;
    for (let i = 0; i < preDash.length; i += 1) {
      const tok = preDash[i] as string;
      if (tok.startsWith("-")) {
        if (!tok.includes("=") && GLOBAL_VALUE_FLAGS.has(tok)) i += 1;
        continue;
      }
      cmdIdx = i;
      break;
    }
    if (cmdIdx === -1) throw usageErr("commander.unknownCommand", "error: missing command");
    const cmdName = raw[cmdIdx] as string;
    const spec = this.commands.get(cmdName);
    if (!spec) throw usageErr("commander.unknownCommand", `error: unknown command '${cmdName}'`);

    const rem = raw.filter((_, idx) => idx !== cmdIdx);
    const positionals: string[] = [];
    const opts: Record<string, unknown> = {};
    let afterDash = false;

    for (let i = 0; i < rem.length; i += 1) {
      const tok = rem[i] as string;
      if (!afterDash && tok === "--") {
        afterDash = true;
        continue;
      }
      if (!afterDash && tok.startsWith("-") && tok !== "-") {
        const eq = tok.indexOf("=");
        const flag = eq === -1 ? tok : tok.slice(0, eq);
        const inlineVal = eq === -1 ? undefined : tok.slice(eq + 1);
        const opt = spec.options.get(flag);
        if (!opt) throw usageErr("commander.unknownOption", `error: unknown option '${flag}'`);
        if (!opt.expectsValue) {
          if (inlineVal !== undefined)
            throw usageErr(
              "commander.unknownOption",
              `error: option '${flag}' does not take an argument`,
            );
          opts[opt.propName] = true;
          continue;
        }
        let val = inlineVal;
        if (val === undefined) {
          if (i + 1 >= rem.length) {
            const c = opt.required
              ? "commander.missingMandatoryOptionValue"
              : "commander.optionMissingArgument";
            const m = opt.required
              ? `error: required option '${opt.flags}' not specified`
              : `error: option '${opt.flags}' argument missing`;
            throw usageErr(c, m);
          }
          val = rem[++i] as string;
        }
        opts[opt.propName] = opt.parse ? opt.parse(val) : val;
        continue;
      }
      positionals.push(tok);
    }

    for (const opt of spec.options.values()) {
      if (opt.required && opts[opt.propName] === undefined) {
        throw usageErr(
          "commander.missingMandatoryOptionValue",
          `error: required option '${opt.flags}' not specified`,
        );
      }
    }
    for (let i = 0; i < spec.args.length; i += 1) {
      const arg = spec.args[i] as ArgSpec;
      if (arg.required && positionals[i] === undefined)
        throw usageErr(
          "commander.missingArgument",
          `error: missing required argument '${arg.name}'`,
        );
    }
    await spec.handler(positionals, opts);
  }
}

export { CliProgram as Command };
export type HumanRenderer = (envelope: JsonEnvelope) => string;
const humanRenderers = new Map<string, HumanRenderer>();
export const registerHumanRenderer = (command: string, renderer: HumanRenderer): void => {
  humanRenderers.set(command, renderer);
};
export function writeResult(io: CliIo, envelope: JsonEnvelope, json = false): void {
  if (json) {
    io.writeOut(`${JSON.stringify(envelope)}\n`);
    return;
  }
  const renderer = humanRenderers.get(envelope.command);
  io.writeOut(
    renderer ? renderer(envelope) : `${envelope.ok ? "OK" : "FAILED"} ${envelope.command}\n`,
  );
}

export type CommandOption = {
  flags: string;
  description: string;
  parse?: ((value: string) => unknown) | undefined;
};
export const cmdOpt = (
  flags: string,
  description: string,
  parse?: (value: string) => unknown,
): CommandOption => ({ flags, description, parse });
export type CommandRunResult = {
  data: unknown;
  warnings: JsonEnvelope["warnings"];
  next: string[];
};
export type CommandDeclaration = {
  command: string;
  description: string;
  options?: CommandOption[] | undefined;
  run: (
    args: string[],
    options: Record<string, unknown>,
    workspaceRoot: string,
  ) => Promise<CommandRunResult>;
  errorNext?: (string[] | ((error: unknown) => string[])) | undefined;
  human?: ((envelope: JsonEnvelope) => string) | undefined;
};

export function defineCommand(
  program: CliProgram,
  io: CliIo,
  setExitCode: (code: number) => void,
  declaration: CommandDeclaration,
): void {
  const cmd = program.command(declaration.command);
  cmd.description(declaration.description);
  const name = cmd.name();
  cmd.option("--workspace <path>", "workspace path");
  for (const o of declaration.options ?? []) cmd.option(o.flags, o.description, o.parse);
  cmd.option("--json", "write machine-readable JSON");
  if (declaration.human) registerHumanRenderer(name, declaration.human);

  cmd.action(async (args, options) => {
    let workspace: string | null = null;
    const json = options.json === true;
    try {
      workspace = await core.resolveWorkspaceRoot({
        workspaceRoot: options.workspace as string | undefined,
      });
      const res = await declaration.run(args, options, workspace);
      writeResult(io, { ok: true, command: name, workspace, ...res }, json);
      setExitCode(0);
    } catch (error) {
      const next =
        declaration.errorNext === undefined
          ? [`Check the workspace path and rerun okfh ${name} --json.`]
          : typeof declaration.errorNext === "function"
            ? declaration.errorNext(error)
            : declaration.errorNext;
      if (writeCliError(io, { command: name, error, workspace, next, json })) {
        setExitCode(1);
        return;
      }
      throw error;
    }
  });
}

export type NormalizedCliError = {
  code: string;
  message: string;
  details?: Record<string, unknown>;
};

export function handleCliError(
  error: unknown,
  io: CliIo,
  options: { command: string; json: boolean; capturedStderr?: string },
): number {
  const { command, json } = options;
  if (error instanceof core.WorkspaceInitError) {
    writeCliError(io, { command: "init", error, json });
    return 1;
  }
  if (error instanceof core.WorkspaceResolutionError) {
    const next = ["Run from inside an OKF Harness workspace or pass --workspace <path>."];
    writeCliError(io, { command, error, workspace: null, next, json });
    return 1;
  }
  if (
    isErrorWithCode(error) &&
    error.code === "PATH_OUTSIDE_WORKSPACE" &&
    "workspaceRoot" in error &&
    typeof error.workspaceRoot === "string"
  ) {
    writeCliError(io, { command, error, workspace: error.workspaceRoot, json });
    return 1;
  }
  if (isUsageError(error)) {
    if (json)
      writeCliError(io, { command, error: { code: error.code, message: error.message }, json });
    else
      io.writeErr(
        options.capturedStderr && options.capturedStderr.length > 0
          ? options.capturedStderr
          : `${error.message}\n`,
      );
    return error.exitCode;
  }
  const message = error instanceof Error ? error.message : "Unknown error.";
  writeCliError(io, { command: "unknown", error: { code: "UNKNOWN", message }, json });
  return 5;
}

type CliErrBase = {
  command: string;
  workspace?: string | null | undefined;
  next?: string[] | undefined;
  json?: boolean | undefined;
};

export function writeCliError(io: CliIo, options: CliErrBase & { error: unknown }): boolean {
  const normalized = normalizeCliError(options.error);
  if (!normalized) return false;
  if (options.json === true) {
    const envp = {
      ok: false,
      command: options.command,
      ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
      data: {},
      warnings: [],
      error: normalized,
      next: options.next ?? [],
    };
    io.writeErr(`${JSON.stringify(envp)}\n`);
  } else {
    const n = options.next?.[0];
    io.writeErr(
      n === undefined ? `${normalized.message}\n` : `${normalized.message}\nNext: ${n}\n`,
    );
  }
  return true;
}

export function writeValidationError(
  io: CliIo,
  options: CliErrBase & {
    code: string;
    message: string;
    details?: Record<string, unknown> | undefined;
  },
): void {
  const error = {
    code: options.code,
    message: options.message,
    ...(options.details === undefined ? {} : { details: options.details }),
  };
  writeCliError(io, { ...options, error, next: options.next ?? [] });
}

function normalizeCliError(error: unknown): NormalizedCliError | undefined {
  if (isUsageError(error)) return undefined;
  if (error instanceof core.WorkspaceResolutionError)
    return { code: error.code, message: error.message, details: { startDir: error.startDir } };
  if (error instanceof core.ReadWorkspaceError) {
    return Object.keys(error.details).length > 0
      ? { code: error.code, message: error.message, details: error.details }
      : { code: error.code, message: error.message };
  }
  if (error instanceof core.GraphWorkspaceError)
    return { code: error.code, message: error.message, details: error.details };
  if (isErrorWithCode(error)) {
    const d = (error as { details?: unknown }).details;
    return typeof d === "object" && d !== null && !Array.isArray(d)
      ? { code: error.code, message: error.message, details: d as Record<string, unknown> }
      : { code: error.code, message: error.message };
  }
  return undefined;
}

const isUsageError = (e: unknown): e is { code: string; exitCode: number; message: string } => {
  const c = e as { code?: unknown; exitCode?: unknown; message?: unknown } | null;
  return (
    typeof c === "object" &&
    c !== null &&
    typeof c.code === "string" &&
    typeof c.exitCode === "number" &&
    typeof c.message === "string"
  );
};
const isErrorWithCode = (e: unknown): e is { code: string; message: string } => {
  const c = e as { code?: unknown; message?: unknown } | null;
  return (
    typeof c === "object" &&
    c !== null &&
    typeof c.code === "string" &&
    typeof c.message === "string"
  );
};

export type InitAgentTarget = AgentInstallTarget | "none";

export function parseIntegerOption(value: string): number {
  const t = value.trim();
  if (!/^-?\d+$/.test(t) || !Number.isSafeInteger(Number(t))) {
    throw usageErr(
      "commander.invalidArgument",
      `Expected an integer option value, received: ${value}`,
    );
  }
  return Number(t);
}

export function commandFromArgv(argv: string[]): string {
  const raw = argv.slice(2);
  const dd = raw.indexOf("--");
  const args = dd === -1 ? raw : raw.slice(0, dd);
  const pos: string[] = [];
  for (let i = 0; i < args.length && pos.length < 2; i += 1) {
    const arg = args[i] as string;
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && GLOBAL_VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    pos.push(arg);
  }
  const [cmd, action] = pos;
  if (!cmd) return "unknown";
  return ["agent", "bootstrap", "ingest", "source"].includes(cmd) && action
    ? `${cmd} ${action}`
    : cmd;
}

export const parseAgentInstallTarget = (s: string): AgentInstallTarget | undefined =>
  s === "claude" || s === "codex" || s === "all" ? s : undefined;
export const parseInitAgentTarget = (s: string): InitAgentTarget | undefined =>
  s === "none"
    ? "none"
    : s === "claude,codex" || s === "codex,claude"
      ? "all"
      : parseAgentInstallTarget(s);

export type WorkspaceRefreshHint = {
  agentClient: AgentAdapter;
  workspacePath: string;
  message: string;
  commands?: [string, string];
};
export type CreateWorkspaceRefreshHintOptions = {
  agentClient: AgentAdapter;
  workspaceRoot: string;
  runtimePlatform?: NodeJS.Platform | string;
  env?: NodeJS.ProcessEnv;
  executableOnPath?: (
    executable: string,
    context: { runtimePlatform: NodeJS.Platform | string; env: NodeJS.ProcessEnv },
  ) => Promise<boolean>;
};

const REFRESH_PROFILES: Record<AgentAdapter, [string, string, string]> = {
  claude: ["claude", "Claude Code", "/okf-harness"],
  codex: ["codex", "Codex", "$okf-harness"],
};

export async function createWorkspaceRefreshHint(
  options: CreateWorkspaceRefreshHintOptions,
): Promise<WorkspaceRefreshHint> {
  const runtimePlatform = options.runtimePlatform ?? process.platform;
  const env = options.env ?? process.env;
  const [executable, label, skill] = REFRESH_PROFILES[options.agentClient];
  const workspacePath = pack.pathApiFor(runtimePlatform).resolve(options.workspaceRoot);
  const checkPath =
    options.executableOnPath ??
    (async (exe, ctx) => {
      const sep = ctx.runtimePlatform === "win32" ? ";" : ":";
      const pathVal = (ctx.env.PATH ?? "").split(sep).join(path.delimiter);
      return (await pack.findExecutable(exe, { ...ctx.env, PATH: pathVal })) !== undefined;
    });
  const base = { agentClient: options.agentClient, workspacePath };
  if (!(await checkPath(executable, { runtimePlatform, env }))) {
    return {
      ...base,
      message: `Open ${label} from ${workspacePath} so ${skill} is loaded. The ${executable} executable was not found on PATH, so no command lines are included.`,
    };
  }
  const rawShell =
    env.SHELL ?? Object.entries(env).find(([k]) => k.toLowerCase() === "shell")?.[1] ?? "";
  const shell =
    runtimePlatform !== "win32"
      ? "posix"
      : /\b(?:pwsh|powershell)(?:\.exe)?\b/i.test(rawShell)
        ? "powershell"
        : /\bcmd(?:\.exe)?\b/i.test(rawShell)
          ? "cmd"
          : undefined;
  if (!shell) {
    return {
      ...base,
      message: `Open ${label} from ${workspacePath} so ${skill} is loaded. The active Windows shell could not be detected safely, so no command lines are included.`,
    };
  }
  if (shell === "cmd" && /[%!]/.test(workspacePath)) {
    return {
      ...base,
      message: `Open ${label} from ${workspacePath} so ${skill} is loaded. The workspace path contains characters that are unsafe for Command Prompt command lines, so no command lines are included.`,
    };
  }
  const cdCmd =
    shell === "cmd"
      ? `cd /d "${workspacePath.replaceAll('"', '""')}"`
      : shell === "powershell"
        ? `Set-Location -LiteralPath '${workspacePath.replaceAll("'", "''")}'`
        : `cd '${workspacePath.replaceAll("'", "'\\''")}'`;
  return {
    ...base,
    message: `Start a fresh ${label} session from ${workspacePath} so ${skill} is loaded.`,
    commands: [cdCmd, executable],
  };
}

const execFileAsync = promisify(execFile);
export const GRAPH_OPEN_FAILED = "GRAPH_OPEN_FAILED" as const;
export type GraphOpenRunner = (executable: string, args: string[]) => Promise<void>;
export type OpenGraphReportOptions = {
  runtimePlatform?: NodeJS.Platform | string | undefined;
  runExecutable?: GraphOpenRunner | undefined;
};
export class GraphOpenError extends Error {
  readonly code = GRAPH_OPEN_FAILED;
  constructor(
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "GraphOpenError";
  }
}

export async function openGraphReport(
  htmlPath: string,
  options: OpenGraphReportOptions = {},
): Promise<void> {
  const platform = options.runtimePlatform ?? process.platform;
  const run =
    options.runExecutable ??
    (async (exe, args) => void (await execFileAsync(exe, args, { windowsHide: true })));
  const cmd =
    platform === "darwin"
      ? { exe: "open", args: [htmlPath] }
      : platform === "win32"
        ? { exe: "cmd.exe", args: ["/d", "/s", "/c", "start", "", htmlPath] }
        : platform === "linux"
          ? { exe: "xdg-open", args: [htmlPath] }
          : null;
  if (!cmd) {
    throw new GraphOpenError(`Node platform ${platform} cannot automatically open graph reports.`, {
      nodePlatform: platform,
      htmlPath,
    });
  }
  try {
    await run(cmd.exe, cmd.args);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    throw new GraphOpenError(
      `Graph report was generated, but OKF Harness could not open it automatically: ${htmlPath}`,
      { nodePlatform: platform, htmlPath, executable: cmd.exe, error },
    );
  }
}
