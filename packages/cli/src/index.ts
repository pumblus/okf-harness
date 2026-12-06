import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import type {
  BootstrapAgent,
  BootstrapAgentDetection,
  BootstrapLifecycleResult,
  BootstrapStatus,
  InstallAgentAdaptersResult,
} from "@okf-harness/agent-pack";
import * as pack from "@okf-harness/agent-pack";
import type {
  CheckResult,
  EvidenceBriefResult,
  EvidenceBudgetPreset,
  InitWorkspaceResult,
  WorkspaceStatus,
} from "@okf-harness/core";
import * as core from "@okf-harness/core";
import { runDoctor } from "./doctor.js";
import type { CliIo, CliProgram, JsonEnvelope } from "./router.js";
import * as rt from "./router.js";

export type { CliIo, JsonEnvelope } from "./router.js";
export const packageInfo = { name: "@okf-harness/cli", role: "cli" } as const;
export type PackageInfo = typeof packageInfo;

const makeEmit = (io: CliIo, setExitCode: (c: number) => void, json: boolean) => ({
  done: (
    ok: boolean,
    command: string,
    workspace: string | null,
    data: unknown,
    next: string[],
    warnings: JsonEnvelope["warnings"] = [],
  ) => {
    rt.writeResult(io, { ok, command, workspace, data, warnings, next }, json);
    setExitCode(ok ? 0 : 1);
  },
  bad: (
    command: string,
    code: string,
    message: string,
    next: string[],
    workspace?: string | null,
    exitCode = 1,
    details?: Record<string, unknown>,
  ) => {
    rt.writeValidationError(io, { command, code, message, workspace, details, next, json });
    setExitCode(exitCode);
  },
});

const regCmd = (
  program: CliProgram,
  spec: string,
  desc: string,
  opts: ReadonlyArray<[string, boolean?]>,
  fn: (args: string[], options: Record<string, unknown>) => Promise<void> | void,
) => {
  const cmd = program.command(spec);
  cmd.description(desc);
  for (const [flags, req] of opts) {
    if (req) cmd.requiredOption(flags, flags);
    else cmd.option(flags, flags);
  }
  cmd.action(fn);
};

export async function runCli(
  argv: string[] = process.argv,
  io: CliIo = {
    writeOut: (c) => process.stdout.write(c),
    writeErr: (c) => process.stderr.write(c),
  },
): Promise<number> {
  const program = new rt.CliProgram()
    .name("okfh")
    .description("OKF Harness command line interface.");
  let exitCode = 0;
  const raw = argv.slice(2);
  const dd = raw.indexOf("--");
  const json = (dd === -1 ? raw : raw.slice(0, dd)).includes("--json");
  const setExitCode = (code: number): void => {
    exitCode = code;
  };

  registerInitCommand(program, io, setExitCode);
  registerWorkspaceCommands(program, io, setExitCode);
  registerQueryCommands(program, io, setExitCode);
  registerRecoveryCommands(program, io, setExitCode);
  registerDoctorCommand(program, io, setExitCode);
  registerSourceCommands(program, io, setExitCode);
  registerAgentCommands(program, io, setExitCode);
  registerBootstrapCommands(program, io, setExitCode);

  try {
    await program.parseAsync(argv, io);
    return exitCode;
  } catch (error) {
    return rt.handleCliError(error, io, { command: rt.commandFromArgv(argv), json });
  }
}

function registerInitCommand(
  program: CliProgram,
  io: CliIo,
  setExitCode: (c: number) => void,
): void {
  regCmd(
    program,
    "init <workspace>",
    "Initialize an OKF Harness workspace.",
    [["--name <name>", true], ["--agents <agents>"], ["--dry-run"], ["--json"]],
    async (args, options) => {
      const workspace = args[0] as string;
      const workspaceRoot = path.resolve(workspace);
      const json = options.json === true;
      const { done, bad } = makeEmit(io, setExitCode, json);
      const agentsOpt = options.agents as string | undefined;
      if (agentsOpt === undefined) {
        const msg =
          "Choose an agent adapter with --agents codex or --agents claude. Use --agents all only if you want both.";
        const next = [
          "Rerun okfh init with --agents codex, --agents claude, --agents all, or --agents none.",
        ];
        return bad("init", "AGENT_TARGET_REQUIRED", msg, next, workspaceRoot);
      }
      const agentTarget = rt.parseInitAgentTarget(agentsOpt);
      if (!agentTarget) {
        const msg = "Agents must be one of: claude, codex, all, none, claude,codex.";
        const next = ["Rerun okfh init with --agents all, claude, codex, none, or claude,codex."];
        return bad("init", "INVALID_AGENT_TARGET", msg, next, workspaceRoot);
      }

      const existed = await stat(workspaceRoot).then(
        () => true,
        (e) => (core.errorCode(e) === "ENOENT" ? false : Promise.reject(e)),
      );
      let res: InitWorkspaceResult;
      let wrote = false;
      let install: InstallAgentAdaptersResult | undefined;
      try {
        res = await core.initWorkspace({
          workspaceRoot: workspace,
          name: options.name as string,
          dryRun: options.dryRun === true,
        });
        wrote = !res.dryRun;
        if (agentTarget !== "none") {
          install = await pack.installAgentAdapters({
            workspaceRoot: res.workspaceRoot,
            adapter: agentTarget,
            dryRun: res.dryRun,
          });
        }
        if (!res.dryRun) await core.initializeRecovery(res.workspaceRoot);
      } catch (e) {
        if (wrote) {
          await rm(workspaceRoot, { recursive: true, force: true });
          if (existed) await mkdir(workspaceRoot, { recursive: true });
        }
        if (e instanceof core.WorkspaceInitError || e instanceof core.RecoveryError) {
          const next =
            e.code === "INIT_NOT_EMPTY"
              ? "Choose an empty directory, or run okfh doctor --workspace <path> --json."
              : e.code === "INIT_NESTED_WORKSPACE"
                ? "Use the existing workspace, or choose an empty directory outside it."
                : e instanceof core.RecoveryError
                  ? "Check the local runtime and rerun okfh init --json."
                  : "Fix the initialization input and rerun okfh init --json.";
          rt.writeCliError(io, {
            command: "init",
            error: e,
            workspace: workspaceRoot,
            next: [next],
            json,
          });
          setExitCode(e.code === "RECOVERY_UNAVAILABLE" ? 4 : 1);
          return;
        }
        throw e;
      }

      const ok = res.lint.ok && (install?.conflicts.length ?? 0) === 0;
      const vis = (vals: string[]) =>
        [...new Set(vals)].filter((f) => !/(^|\/)(?:\.git|\.okfh\/recovery(?:\/|$))/.test(f));
      const refresh =
        ok && !res.dryRun && (agentTarget === "claude" || agentTarget === "codex")
          ? await rt.createWorkspaceRefreshHint({
              agentClient: agentTarget,
              workspaceRoot: res.workspaceRoot,
            })
          : undefined;
      const written = [
        ...res.files,
        ...(install?.writtenFiles ?? []),
        ...(install?.replacedFiles ?? []),
      ];
      const data = {
        name: res.name,
        dryRun: res.dryRun,
        agents:
          install === undefined ? { requested: agentTarget } : { requested: agentTarget, install },
        refresh,
        files: vis(res.dryRun ? res.files : written),
        plannedFiles: vis(res.dryRun ? [...res.files, ...(install?.plannedFiles ?? [])] : []),
        directories: res.directories,
        lint: res.lint,
      };
      const next = [
        "Use the generated OKF Harness skills from Claude Code or Codex.",
        "Run okfh check --workspace <path> --json after editing wiki files.",
      ];
      done(ok, "init", res.workspaceRoot, data, next, res.warnings);
    },
  );
}

const NEXT_INIT_WS =
  "Ask your agent to initialize this folder as an OKF Harness workspace before continuing.";
const NEXT_FIX_OKF = "Ask your agent to fix OKF conformance before answering from this workspace.";

export function registerWorkspaceCommands(
  program: CliProgram,
  io: CliIo,
  setExitCode: (c: number) => void,
): void {
  rt.registerHumanRenderer("status", (e) => {
    const d = e.data as { inbox?: { count?: number } } | undefined;
    const inboxCount = typeof d?.inbox?.count === "number" ? d.inbox.count : 0;
    const inboxLine =
      inboxCount > 0 ? `Inbox: ${inboxCount} pending ${inboxCount === 1 ? "file" : "files"}\n` : "";
    return `${e.ok ? "OK" : "FAILED"} status\n${inboxLine}${e.next[0] ? `Next: ${e.next[0]}\n` : ""}`;
  });
  rt.registerHumanRenderer("check", humanCheck);
  const resWs = (options: Record<string, unknown>) =>
    core.resolveWorkspaceRoot({ workspaceRoot: options.workspace as string | undefined });

  regCmd(
    program,
    "status",
    "Report OKF Harness workspace status.",
    [["--workspace <path>"], ["--json"]],
    async (_args, options) => {
      const { status: res, sources } = await readWorkspaceStatusWithSources(await resWs(options));
      const { done } = makeEmit(io, setExitCode, options.json === true);
      const data = {
        initialized: res.initialized,
        name: res.name,
        wikiFiles: res.wikiFiles,
        concepts: res.concepts,
        inbox: {
          count: res.inbox.length,
          files: res.inbox,
        },
        check: { status: res.check.status, okfVersion: res.check.okfVersion },
        capabilities: {
          evidence: "available",
          search: "available",
          read: "available",
          graph: "available",
        },
      };
      const ok = res.initialized && res.check.status !== "blocked";
      done(ok, "status", res.workspaceRoot, data, [workspaceNextStep(res, sources)], res.warnings);
    },
  );

  regCmd(
    program,
    "check",
    "Check OKF conformance and OKF Harness maintainability.",
    [["--workspace <path>"], ["--json"]],
    async (_args, options) => {
      const ws = await resWs(options);
      const { status: st, sources } = await readWorkspaceStatusWithSources(ws);
      const { done, bad } = makeEmit(io, setExitCode, options.json === true);
      if (!st.initialized) {
        const msg = "Workspace is not initialized. Run okfh init first.";
        return bad("check", "WORKSPACE_NOT_INITIALIZED", msg, [NEXT_INIT_WS], st.workspaceRoot);
      }
      done(st.check.status !== "blocked", "check", ws, st.check, [workspaceNextStep(st, sources)]);
    },
  );

  regCmd(
    program,
    "adopt-runtime",
    "Record this Harness runtime's version as the workspace runtime pin.",
    [["--workspace <path>"], ["--dry-run"], ["--json"]],
    async (_args, options) => {
      const ws = await resWs(options);
      const dryRun = options.dryRun === true;
      const { done, bad } = makeEmit(io, setExitCode, options.json === true);
      try {
        const pin = await core.recordRuntimePin(ws, { dryRun });
        const data = { runtime: { version: pin.version }, state: pin.state, dryRun };
        done(true, "adopt-runtime", ws, data, [
          "Continue the workspace request that needed a runtime pin.",
        ]);
      } catch (e) {
        if (!(e instanceof core.WorkspaceConfigError)) throw e;
        const next = [
          "Ask your agent to fix okfh.config.yaml before recording the workspace runtime pin.",
        ];
        bad("adopt-runtime", e.code, e.message, next, ws, 1, { issues: e.issues });
      }
    },
  );
}

export function humanCheck(envelope: JsonEnvelope): string {
  const d = envelope.data as Partial<CheckResult>;
  const details = [
    ...new Set([
      ...(d.currency?.dangling.map((x) => x.original) ?? []),
      ...(d.currency?.diagnostics?.map((x) => x.code) ?? []),
    ]),
  ];
  const stMap: Record<string, string> = {
    ready: "Ready",
    needs_attention: "Needs attention",
    blocked: "Blocked",
  };
  const cur =
    d.currency === undefined
      ? "no currency verdict"
      : !d.currency.sealed
        ? `not sealed (${details.join(", ")})`
        : d.currency.promotedSources === 0
          ? "no promoted sources to reconcile"
          : "sealed";
  const rows = [
    `Status: ${stMap[d.status ?? ""] ?? "Unknown"}`,
    `OKF version: ${d.okfVersion ?? "unknown"}`,
    `OKF conformance: ${d.okfConformance?.ok === false ? "fail" : "pass"}`,
    `Harness lint: ${d.harnessLint?.ok === false ? "needs attention" : "pass"}`,
    `Currency: ${cur}`,
  ];
  for (const p of ["high", "medium", "low"] as const) {
    const fs = d.harnessLint?.findings[p] ?? [];
    if (fs.length > 0)
      rows.push(
        `${p}: ${fs.length}`,
        ...fs.map((f) => `- ${f.code ?? "ISSUE"}${f.path ? ` ${f.path}` : ""}`),
      );
  }
  return `${rows.join("\n")}\n${envelope.next[0] ? `Next: ${envelope.next[0]}\n` : ""}`;
}

async function readWorkspaceStatusWithSources(workspaceRootInput: string): Promise<{
  status: WorkspaceStatus;
  sources: ReadonlyArray<{ kind: string }>;
}> {
  const snapshot = await core.readWorkspaceSnapshot(workspaceRootInput);
  const status = await core.readWorkspaceStatusFromSnapshot(snapshot);
  return {
    status,
    sources: snapshot.config ? snapshot.manifestEntries : [],
  };
}

function workspaceNextStep(st: WorkspaceStatus, sources: ReadonlyArray<{ kind: string }>): string {
  if (!st.initialized) return NEXT_INIT_WS;
  if (st.check.status === "blocked") return NEXT_FIX_OKF;
  if (st.check.status === "needs_attention")
    return "Ask your agent to handle the check findings before answering from this workspace.";
  if (sources.length === 0)
    return "Ask your agent to add one local source file, such as a PDF or Markdown note, to this workspace.";
  if (!sources.some((s) => s.kind === "file"))
    return "Ask your agent to add a local source file or save the webpage content as a file; URL sources are pointers only.";
  return st.concepts === 0
    ? "Ask your agent to update the wiki with citations from the registered local source."
    : "Ask your agent to answer these questions from synthesized wiki evidence: what is the source mainly about, what are its key conclusions, and where does the evidence come from?";
}

function registerQueryCommands(
  program: CliProgram,
  io: CliIo,
  setExitCode: (c: number) => void,
): void {
  rt.defineCommand(program, io, setExitCode, {
    command: "search <query>",
    description: "Search synthesized OKF wiki concept documents.",
    options: [rt.cmdOpt("--limit <number>", "maximum results to return", rt.parseIntegerOption)],
    run: async (args, options, workspaceRoot) => {
      const res = await core.searchWorkspace({
        workspaceRoot,
        query: args[0] as string,
        limit: options.limit as number | undefined,
      });
      const { workspaceRoot: _ws, warnings, ...data } = res;
      const next =
        data.totalMatches === 0
          ? [
              "Run okfh read index --json to inspect the wiki map.",
              "Try broader keywords, or ingest sources first if the material is only registered raw source.",
            ]
          : ["Run okfh read <concept-id> --json for the most relevant candidate."];
      return { data, warnings, next };
    },
    human: (e) => {
      const d = e.data as {
        results?: Array<{ title?: string; path?: string; type?: string; score?: number }>;
        totalMatches?: number;
        truncated?: boolean;
      };
      const rows = (d.results ?? []).map(
        (r, i) =>
          `${i + 1}. ${r.title ?? "(untitled)"} [${r.type ?? "Unknown"}] ${r.path ?? "(unknown path)"}${r.score === undefined ? "" : ` score=${r.score}`}`,
      );
      return `Found ${d.totalMatches ?? rows.length}${d.truncated ? " (truncated)" : ""}\n${rows.join("\n")}${rows.length > 0 ? "\n" : ""}`;
    },
  });

  const parseBudget = (v: string): EvidenceBudgetPreset => {
    if (v === "compact" || v === "standard" || v === "large") return v;
    throw new rt.CliUsageError(
      1,
      "commander.invalidArgument",
      `Expected compact, standard, or large evidence budget, received: ${v}`,
    );
  };
  rt.defineCommand(program, io, setExitCode, {
    command: "evidence <question>",
    description: "Prepare a bounded OKF evidence brief.",
    options: [
      rt.cmdOpt("--budget <preset>", "budget preset", parseBudget),
      rt.cmdOpt("--max-chars <number>", "character budget", rt.parseIntegerOption),
    ],
    run: async (args, options, workspaceRoot) => {
      const res = await core.planEvidenceBrief({
        workspaceRoot,
        question: args[0] as string,
        budget: options.budget as EvidenceBudgetPreset | undefined,
        maxChars: options.maxChars as number | undefined,
      });
      const { workspaceRoot: _ws, warnings, ...data } = res;
      const next = data.limits.some((l) => l.code === "NO_MATCHES")
        ? ["Try broader keywords only if the user asks to broaden the evidence search."]
        : data.evidence.length === 0 && data.candidates.length === 0 && data.seals.length > 0
          ? []
          : ["Run okfh read <concept-id> --json only for a bounded follow-up."];
      return { data, warnings, next };
    },
    human: (e) => {
      const d = e.data as Partial<EvidenceBriefResult>;
      const rows = [
        `Evidence: ${d.evidence?.length ?? 0}`,
        `Candidates: ${d.candidates?.length ?? 0}`,
      ];
      for (const s of d.seals ?? []) {
        const anchor = [s.sourceId, s.sourcePath].filter(Boolean).join(" ");
        rows.push(
          `Seal ${s.code}${anchor ? `: ${anchor}` : ""}`,
          `- Sealed: ${s.sealed.join(", ") || "(none)"}`,
          `- Basis: ${s.basis}`,
        );
      }
      return `${rows.join("\n")}\n`;
    },
  });

  rt.defineCommand(program, io, setExitCode, {
    command: "read <target>",
    description: "Read a bounded OKF wiki document.",
    options: [
      rt.cmdOpt("--section <heading>", "section heading"),
      rt.cmdOpt("--section-id <id>", "section id"),
      rt.cmdOpt("--offset <number>", "offset", rt.parseIntegerOption),
      rt.cmdOpt("--limit <number>", "limit", rt.parseIntegerOption),
      rt.cmdOpt("--full", "full read"),
    ],
    run: async (args, options, workspaceRoot) => {
      const res = await core.readWorkspaceDocument({
        workspaceRoot,
        target: args[0] as string,
        section: options.section as string | undefined,
        sectionId: options.sectionId as string | undefined,
        offset: options.offset as number | undefined,
        limit: options.limit as number | undefined,
        full: options.full === true,
      });
      const { workspaceRoot: _ws, warnings, ...data } = res;
      const next = data.content.truncated
        ? ["Use --section, --section-id, --offset/--limit, or --full to continue reading."]
        : [];
      return { data, warnings, next };
    },
    errorNext: ["Run okfh search with broader keywords, then read one returned concept path."],
    human: (e) => {
      const d = e.data as {
        metadata?: { title?: string; type?: string };
        target?: { path?: string };
        content?: { text?: string; truncated?: boolean };
      };
      return `${d.metadata?.title ?? "(untitled)"} [${d.metadata?.type ?? "Unknown"}] ${d.target?.path ?? "(unknown path)"}${d.content?.truncated ? " truncated" : ""}\n\n${d.content?.text ?? ""}\n`;
    },
  });

  rt.defineCommand(program, io, setExitCode, {
    command: "graph",
    description: "Generate OKF backlinks data and a self-contained graph report.",
    options: [rt.cmdOpt("--open", "open graph report")],
    run: async (_args, options, workspaceRoot) => {
      const { workspaceRoot: _ws, ...data } = await core.buildWorkspaceGraph({ workspaceRoot });
      if (options.open === true) await rt.openGraphReport(data.report.htmlPath);
      const next =
        options.open === true ? [] : ["Open the graph HTML report in a browser if needed."];
      return { data, warnings: [], next };
    },
    errorNext: (err) =>
      err instanceof rt.GraphOpenError
        ? [
            "Open the generated graph HTML report manually, or rerun okfh graph --json without --open.",
          ]
        : ["Check write permissions under .okfh and rerun okfh graph --json."],
    human: (e) => {
      const d = e.data as { report?: { htmlPath?: string; backlinksPath?: string } };
      return `Graph report: ${d.report?.htmlPath ?? "(not written)"}\nBacklinks: ${d.report?.backlinksPath ?? "(not written)"}\n`;
    },
  });
}

function registerRecoveryCommands(
  program: CliProgram,
  io: CliIo,
  setExitCode: (c: number) => void,
): void {
  rt.defineCommand(program, io, setExitCode, {
    command: "checkpoint",
    description: "Create a completion checkpoint for the workspace.",
    options: [rt.cmdOpt("--judgment <text>", "judgment note")],
    run: async (_args, options, workspaceRoot) => {
      const judgment = (options.judgment as string | undefined) ?? "";
      return {
        data: { completion: await core.createCheckpoint(workspaceRoot, judgment) },
        warnings: [],
        next: [],
      };
    },
  });
  rt.defineCommand(program, io, setExitCode, {
    command: "restore <completion-id>",
    description: "Restore the workspace to a prior completion.",
    run: async (args, _options, workspaceRoot) => ({
      data: { completion: await core.restoreCompletion(workspaceRoot, args[0] as string) },
      warnings: [],
      next: [],
    }),
    errorNext: [
      "Run okfh history --json to list completions, then rerun okfh restore <completion-id> --json.",
    ],
  });
  rt.defineCommand(program, io, setExitCode, {
    command: "history",
    description: "List workspace completions.",
    run: async (_args, _options, workspaceRoot) => ({
      data: { completions: await core.listCompletions(workspaceRoot) },
      warnings: [],
      next: [],
    }),
  });
}

function registerDoctorCommand(
  program: CliProgram,
  io: CliIo,
  setExitCode: (c: number) => void,
): void {
  rt.registerHumanRenderer("doctor", (e) => {
    const d = e.data as {
      checks?: Array<{ label?: string; status?: string; message?: string }>;
      summary?: { pass?: number; warn?: number; fail?: number; skip?: number };
    };
    const s = d.summary ?? {};
    const rows = (d.checks ?? []).map(
      (c) => `${(c.status ?? "unknown").toUpperCase()} ${c.label ?? "Check"}: ${c.message ?? ""}`,
    );
    return `Doctor: ${s.pass ?? 0} pass, ${s.warn ?? 0} warn, ${s.fail ?? 0} fail, ${s.skip ?? 0} skip\n${rows.join("\n")}${rows.length > 0 ? "\n" : ""}`;
  });
  regCmd(
    program,
    "doctor",
    "Check okfh, local shell dependencies, and workspace readiness.",
    [["--workspace <path>"], ["--dev"], ["--json"]],
    async (_args, options) => {
      const res = await runDoctor({
        workspaceRoot: options.workspace as string | undefined,
        dev: options.dev === true,
      });
      const { done } = makeEmit(io, setExitCode, options.json === true);
      const next = res.ok
        ? ["Use okfh --json commands through the local shell for OKF Harness workflows."]
        : ["Fix failed checks, then rerun okfh doctor --json."];
      const warnings = res.checks
        .filter((c) => c.status === "warn")
        .map((c) => ({ code: c.id.toUpperCase().replaceAll("-", "_"), message: c.message }));
      const data = { checks: res.checks, groups: res.groups, summary: res.summary };
      done(res.ok, "doctor", res.workspace, data, next, warnings);
    },
  );
}

function registerSourceCommands(
  program: CliProgram,
  io: CliIo,
  setExitCode: (c: number) => void,
): void {
  const runSourceOp = async (
    command: string,
    ws: string,
    json: boolean,
    errNext: string,
    exitFor: (code: string) => number,
    fn: () => Promise<{ workspace: string; data: unknown; next: string[] }>,
  ) => {
    try {
      const out = await fn();
      makeEmit(io, setExitCode, json).done(true, command, out.workspace, out.data, out.next);
    } catch (e) {
      if (e instanceof core.SourceManagementError) {
        rt.writeCliError(io, {
          command,
          error: e,
          workspace: path.resolve(ws),
          next: [errNext],
          json,
        });
        setExitCode(exitFor(e.code));
        return;
      }
      throw e;
    }
  };

  regCmd(
    program,
    "source <action> [input] [revision]",
    "Register, list, and reconcile OKF Harness raw sources.",
    [
      ["--workspace <path>", true],
      ["--dry-run"],
      ["--note <text>"],
      ["--text <text>"],
      ["--title <title>"],
      ["--source-url <url>"],
      ["--original-filename <filename>"],
      ["--json"],
    ],
    async (args, options) => {
      const [action, input, revision] = args;
      const ws = options.workspace as string;
      const json = options.json === true;
      const { bad } = makeEmit(io, setExitCode, json);
      if (action === "list") {
        const nextMsg = "Check the workspace path and rerun okfh source list --json.";
        return runSourceOp(
          "source list",
          ws,
          json,
          nextMsg,
          () => 1,
          async () => {
            const r = await core.listSources({ workspaceRoot: ws });
            return { workspace: r.workspaceRoot, data: { sources: r.sources }, next: [] };
          },
        );
      }
      if (action === "reconcile") {
        const nextMsg = "Review the suspected revision, then rerun okfh source reconcile --json.";
        return runSourceOp(
          "source reconcile",
          ws,
          json,
          nextMsg,
          () => 1,
          async () => {
            const r = await core.clearReconciliation({
              workspaceRoot: ws,
              priorSourceId: input ?? "",
              revisionSourceId: revision ?? "",
              note: (options.note as string | undefined) ?? "",
            });
            const next = ["Run okfh check --workspace <path> --json."];
            return {
              workspace: r.workspaceRoot,
              data: { acknowledgement: r.acknowledgement },
              next,
            };
          },
        );
      }
      if (action !== "add") {
        const msg = "Source action must be one of: add, list, reconcile.";
        const next = ["Use okfh source add <path-or-url> --workspace <path> --json."];
        return bad("source", "INVALID_SOURCE_ACTION", msg, next, path.resolve(ws));
      }
      const text = options.text as string | undefined;
      const title = options.title as string | undefined;
      const sourceUrl = options.sourceUrl as string | undefined;
      const originalFilename = options.originalFilename as string | undefined;
      if (input === undefined && text === undefined) {
        const msg = "source add requires a file path, URL, or --text content.";
        const next = ["Pass a local file path, URL, or --text content to okfh source add."];
        return bad("source add", "SOURCE_INPUT_REQUIRED", msg, next, path.resolve(ws), 2);
      }
      if (input !== undefined && text !== undefined) {
        const msg = "Provide either a file/URL input or --text, not both.";
        const next = ["Pass either a file path or --text to okfh source add."];
        return bad("source add", "SOURCE_INPUT_UNSUPPORTED", msg, next, path.resolve(ws), 1);
      }
      const nextMsg =
        "Check the source input and workspace path, then rerun okfh source add --json.";
      const exitFor = (code: string) =>
        code === "SOURCE_INPUT_UNSUPPORTED" || code === "SOURCE_URL_INVALID" ? 1 : 5;
      return runSourceOp("source add", ws, json, nextMsg, exitFor, async () => {
        const r = await core.addSource({
          workspaceRoot: ws,
          input,
          text,
          title,
          sourceUrl,
          originalFilename,
          dryRun: options.dryRun === true,
        });
        return {
          workspace: r.workspaceRoot,
          data: { action: r.action, dryRun: r.dryRun, source: r.source },
          next: [`Run okfh ingest plan ${r.source.id} --workspace <path> --json.`],
        };
      });
    },
  );

  regCmd(
    program,
    "ingest <action> <source>",
    "Plan source ingestion into the OKF wiki.",
    [["--workspace <path>", true], ["--json"]],
    async (args, options) => {
      const [action, sourceInput] = args as [string, string];
      const ws = options.workspace as string;
      const json = options.json === true;
      if (action !== "plan") {
        const next = ["Use okfh ingest plan <source-id-or-path> --workspace <path> --json."];
        return makeEmit(io, setExitCode, json).bad(
          "ingest",
          "INVALID_INGEST_ACTION",
          "Ingest action must be: plan.",
          next,
          path.resolve(ws),
        );
      }
      const nextMsg =
        "Register the source first with okfh source add, then rerun okfh ingest plan.";
      const exitFor = (code: string) => (code === "SOURCE_NOT_REGISTERED" ? 1 : 5);
      return runSourceOp("ingest plan", ws, json, nextMsg, exitFor, async () => {
        const { workspaceRoot, ...data } = await core.createIngestPlan({
          workspaceRoot: ws,
          source: sourceInput,
        });
        return { workspace: workspaceRoot, data, next: [data.nextStep] };
      });
    },
  );
}

function registerAgentCommands(
  program: CliProgram,
  io: CliIo,
  setExitCode: (c: number) => void,
): void {
  regCmd(
    program,
    "agent <action> <adapter>",
    "Install or repair Claude Code and Codex adapter files.",
    [["--workspace <path>", true], ["--dry-run"], ["--force"], ["--json"]],
    async (args, options) => {
      const [action, adapterInput] = args as [string, string];
      const ws = options.workspace as string;
      const { done, bad } = makeEmit(io, setExitCode, options.json === true);
      if (action !== "install") {
        const next = ["Use okfh agent install claude|codex|all --workspace <path> --json."];
        return bad(
          "agent",
          "INVALID_AGENT_ACTION",
          "Agent action must be: install.",
          next,
          path.resolve(ws),
        );
      }
      const adapter = rt.parseAgentInstallTarget(adapterInput);
      if (!adapter) {
        const msg = "Adapter must be one of: claude, codex, all.";
        const next = ["Rerun with adapter claude, codex, or all."];
        return bad("agent install", "INVALID_AGENT_ADAPTER", msg, next, path.resolve(ws));
      }
      const st = await core.readWorkspaceStatus(ws);
      if (!st.initialized) {
        const msg = "Workspace is not initialized. Run okfh init first.";
        const next = ["Run okfh init <workspace> --name <name> --agents all --json first."];
        return bad("agent install", "WORKSPACE_NOT_INITIALIZED", msg, next, st.workspaceRoot);
      }
      const res = await pack.installAgentAdapters({
        workspaceRoot: st.workspaceRoot,
        adapter,
        dryRun: options.dryRun === true,
        force: options.force === true,
      });
      const ok = res.conflicts.length === 0;
      const refresh =
        ok && !res.dryRun && adapter !== "all"
          ? await rt.createWorkspaceRefreshHint({
              agentClient: adapter,
              workspaceRoot: st.workspaceRoot,
            })
          : undefined;
      const next = ok
        ? ["Run okfh status --workspace <path> --json to verify the workspace."]
        : ["Resolve conflicts or rerun with --force after reviewing the files."];
      done(ok, "agent install", st.workspaceRoot, { ...res, refresh }, next);
    },
  );
}

type BootstrapAction = "install" | "repair" | "status" | "uninstall";
type BootstrapAllEntry =
  | {
      agent: BootstrapAgent;
      detected: false;
      skipped: true;
      reason: "not-detected";
      detection: BootstrapAgentDetection;
    }
  | {
      agent: BootstrapAgent;
      detected: true;
      skipped: false;
      detection: BootstrapAgentDetection;
      status?: BootstrapStatus;
      result?: BootstrapLifecycleResult;
    };

function registerBootstrapCommands(
  program: CliProgram,
  io: CliIo,
  setExitCode: (c: number) => void,
): void {
  regCmd(
    program,
    "bootstrap <action>",
    "Manage unified OKF Harness host entrypoints.",
    [["--agents <agents>", true], ["--dry-run"], ["--json"]],
    async (args, options) => {
      const json = options.json === true;
      const dryRun = options.dryRun === true;
      const { done, bad } = makeEmit(io, setExitCode, json);
      const action = (["install", "repair", "status", "uninstall"] as const).find(
        (a) => a === args[0],
      );
      if (!action) {
        const msg = "Bootstrap action must be one of: install, repair, status, uninstall.";
        const next = [
          "Use okfh bootstrap install|repair|status|uninstall --agents codex|claude|all --json.",
        ];
        return bad("bootstrap", "INVALID_BOOTSTRAP_ACTION", msg, next);
      }
      const selection = (["all", "codex", "claude"] as const).find(
        (a) => a === (options.agents as string),
      );
      if (!selection) {
        const msg = "Bootstrap agents must be: codex, claude, or all.";
        const next = ["Rerun with --agents codex, --agents claude, or --agents all."];
        return bad(`bootstrap ${action}`, "INVALID_BOOTSTRAP_AGENT", msg, next);
      }
      if (selection === "all") {
        const envp = await bootstrapAllEnvelope(action, dryRun);
        rt.writeResult(io, envp, json);
        setExitCode(envp.ok ? 0 : 1);
        return;
      }
      if (action === "status") {
        const st = await pack.readBootstrapAgentStatus({ agent: selection });
        const ok = st.state === "installed";
        const warn = ok
          ? []
          : [
              {
                code: "BOOTSTRAP_STATUS",
                message: `${st.detection.label} bootstrap status is ${st.state}.`,
              },
            ];
        return done(
          ok,
          `bootstrap ${action}`,
          null,
          { agent: st.agent, status: st },
          st.next,
          warn,
        );
      }
      const res =
        action === "uninstall"
          ? await pack.uninstallBootstrapAgent({ agent: selection, dryRun })
          : await pack.installBootstrapAgent({ agent: selection, dryRun });
      const ok = res.conflicts.length === 0 && res.status.state !== "unwritable-target";
      done(ok, `bootstrap ${action}`, null, res, res.status.next);
    },
  );
}

async function bootstrapAllEnvelope(
  action: BootstrapAction,
  dryRun: boolean,
): Promise<JsonEnvelope> {
  const agents: BootstrapAllEntry[] = [];
  for (const agent of pack.supportedBootstrapAgents) {
    const detection = await pack.detectBootstrapAgent({ agent });
    if (!detection.detected)
      agents.push({ agent, detected: false, skipped: true, reason: "not-detected", detection });
    else if (action === "status") {
      const status = await pack.readBootstrapAgentStatus({ agent });
      agents.push({ agent, detected: true, skipped: false, detection: status.detection, status });
    } else {
      const result =
        action === "uninstall"
          ? await pack.uninstallBootstrapAgent({ agent, dryRun })
          : await pack.installBootstrapAgent({ agent, dryRun });
      agents.push({
        agent,
        detected: true,
        skipped: false,
        detection: result.status.detection,
        result,
      });
    }
  }
  const failed = agents.filter(
    (e) =>
      e.detected &&
      (e.status !== undefined
        ? e.status.state !== "installed"
        : (e.result?.conflicts.length ?? 0) > 0 || e.result?.status.state === "unwritable-target"),
  );
  const warnings = [
    ...agents
      .filter((e) => !e.detected)
      .map((e) => ({
        code: "BOOTSTRAP_AGENT_NOT_DETECTED",
        message: `${e.detection.label} was not detected; skipped bootstrap ${action}.`,
      })),
    ...failed.map((e) => ({
      code: "BOOTSTRAP_AGENT_FAILED",
      message: `${e.detection.label} bootstrap ${action} needs attention.`,
    })),
  ];
  const next = [
    ...new Set(
      agents.flatMap((e) => (e.detected ? (e.status?.next ?? e.result?.status.next ?? []) : [])),
    ),
  ];
  return {
    ok: failed.length === 0,
    command: `bootstrap ${action}`,
    workspace: null,
    data: { agents, dryRun },
    warnings,
    next,
  };
}
