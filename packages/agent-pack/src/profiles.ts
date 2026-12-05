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
  args: ["uninstall", "-g", "@okf-harness/cli", "@pumblus/okf-harness"],
};
export const isShadowingOkfhExecutable = (p: string): boolean =>
  !/[\\/]node_modules[\\/]\.bin[\\/]/.test(p);

export function collectShadowingGlobalInstalls(opts: {
  executablePath?: string;
  bootstrapVersion?: string;
}): DetectedShadowingGlobalInstall[] {
  return [
    ...(opts.executablePath
      ? [
          {
            id: "runtime" as const,
            label: "Global okfh runtime" as const,
            executablePath: opts.executablePath,
          },
        ]
      : []),
    ...(opts.bootstrapVersion
      ? [
          {
            id: "bootstrap" as const,
            label: "Global bootstrap package" as const,
            packageName: "@pumblus/okf-harness" as const,
            version: opts.bootstrapVersion,
          },
        ]
      : []),
  ];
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

export const supportedNativeIntegrationProfiles: readonly NativeIntegrationProfile[] = [
  {
    id: "claude",
    label: "Claude Code",
    command: "claude",
    supportLevel: "native-supported",
    defaultSelected: true,
    nativeInstall: "okf-harness@okf-harness from the Claude Code marketplace",
    nativeInstallCommands: [
      { command: "claude", args: ["plugin", "marketplace", "add", "pumblus/okf-harness"] },
      { command: "claude", args: ["plugin", "install", "okf-harness@okf-harness"] },
    ],
    verification: {
      commands: [
        { command: "claude", args: ["plugin", "marketplace", "list", "--json"] },
        { command: "claude", args: ["plugin", "list", "--json"] },
      ],
      expectedIdentity:
        "GitHub marketplace pumblus/okf-harness with enabled, error-free plugin okf-harness@okf-harness",
      parse: (out) => {
        const mps = jArr(out[0]).map(rec);
        const pls = jArr(out[1]).map(rec);
        for (const m of mps)
          if (reqStr(m, "source") === "github") reqStr(m, "repo") && reqStr(m, "name");
          else reqStr(m, "name");
        for (const p of pls) {
          reqStr(p, "id");
          reqBool(p, "enabled");
        }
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
    },
  },
  {
    id: "codex",
    label: "Codex",
    command: "codex",
    supportLevel: "native-supported",
    defaultSelected: true,
    nativeInstall: "okf-harness@okf-harness from the Codex marketplace",
    nativeInstallCommands: [
      { command: "codex", args: ["plugin", "marketplace", "add", "pumblus/okf-harness", "--json"] },
      { command: "codex", args: ["plugin", "add", "okf-harness@okf-harness", "--json"] },
    ],
    verification: {
      commands: [{ command: "codex", args: ["plugin", "list", "--json"] }],
      expectedIdentity:
        "enabled plugin okf-harness@okf-harness from GitHub marketplace pumblus/okf-harness",
      parse: (out) => {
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
        if (!installed) return bad("integration-not-installed");
        return enabled ? ok() : bad("integration-disabled");
      },
    },
  },
  {
    id: "opencode",
    label: "OpenCode",
    command: "opencode",
    supportLevel: "native-supported",
    defaultSelected: true,
    nativeInstall: "opencode plugin @pumblus/okf-harness --global",
    nativeInstallCommands: [
      { command: "opencode", args: ["plugin", "@pumblus/okf-harness", "--global"] },
    ],
    verification: {
      commands: [{ command: "opencode", args: ["debug", "config", "--pure"] }],
      expectedIdentity: "global OpenCode plugin @pumblus/okf-harness",
      parse: (out) => {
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
    },
  },
  {
    id: "pi",
    label: "Pi",
    command: "pi",
    supportLevel: "native-supported",
    defaultSelected: true,
    nativeInstall: "pi install npm:@pumblus/okf-harness",
    nativeInstallCommands: [{ command: "pi", args: ["install", "npm:@pumblus/okf-harness"] }],
    verification: {
      commands: [{ command: "pi", args: ["list", "--no-approve"] }],
      expectedIdentity:
        "user package npm:@pumblus/okf-harness installed under node_modules/@pumblus/okf-harness",
      parse: (out) => {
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
          if (line === "User packages:") {
            sec = "user";
            sawSec = true;
          } else if (line === "Project packages:") {
            sec = "project";
            sawSec = true;
          } else if (
            sec === "user" &&
            line.replace(/ \(filtered\)$/, "") === "npm:@pumblus/okf-harness"
          ) {
            sawTarget = true;
            if (
              /(?:^|[\\/])node_modules[\\/]@pumblus[\\/]okf-harness[\\/]?$/.test(
                (lines[i + 1] ?? "").trim(),
              )
            )
              return ok();
          }
        }
        if (!sawSec) throw new BadProbe();
        return bad(sawTarget ? "integration-identity-mismatch" : "integration-not-installed");
      },
    },
  },
  {
    id: "hermes",
    label: "Hermes Agent",
    command: "hermes",
    supportLevel: "native-supported",
    defaultSelected: true,
    nativeInstall: "pumblus/okf-harness/okf-harness from the Hermes skill tap",
    nativeInstallCommands: [
      { command: "hermes", args: ["skills", "tap", "add", "pumblus/okf-harness"] },
      { command: "hermes", args: ["skills", "install", "pumblus/okf-harness/okf-harness"] },
    ],
    verification: {
      commands: [
        { command: "hermes", args: ["skills", "snapshot", "export", "-"] },
        {
          command: "hermes",
          args: ["skills", "search", "okf-harness", "--source", "github", "--json"],
        },
      ],
      expectedIdentity:
        "tap pumblus/okf-harness with installed and discoverable skill pumblus/okf-harness/okf-harness",
      parse: (out) => {
        const snap = jRec(out[0]);
        const skills = reqArr(snap, "skills").map(rec);
        const taps = reqArr(snap, "taps").map(rec);
        const disc = jArr(out[1]).map(rec);
        for (const s of skills) reqStr(s, "identifier");
        for (const t of taps) reqStr(t, "repo");
        for (const d of disc) {
          reqStr(d, "name");
          reqStr(d, "identifier");
        }
        const a = taps.some((t) => t.repo === "pumblus/okf-harness");
        const b = skills.some((s) => s.identifier === "pumblus/okf-harness/okf-harness");
        const c = disc.some(
          (d) => d.name === "okf-harness" && d.identifier === "pumblus/okf-harness/okf-harness",
        );
        if (!a && !b && !c) return bad("integration-not-installed");
        return a && b && c ? ok() : bad("integration-identity-mismatch");
      },
    },
  },
  {
    id: "openclaw",
    label: "OpenClaw",
    command: "openclaw",
    supportLevel: "native-supported",
    defaultSelected: false,
    nativeInstall: "@pumblus/okf-harness from the OpenClaw native skill registry",
    nativeInstallCommands: [
      { command: "openclaw", args: ["skills", "install", "@pumblus/okf-harness", "--global"] },
    ],
    verification: {
      commands: [{ command: "openclaw", args: ["skills", "info", "okf-harness", "--json"] }],
      expectedIdentity: "openclaw-managed valid linked ClawHub skill @pumblus/okf-harness",
      parse: (out) => {
        const sk = jRec(out[0]);
        if (sk.error === "not found" || reqStr(sk, "name") !== "okf-harness")
          return bad("integration-not-installed");
        const src = reqStr(sk, "source");
        const ch = rec(sk.clawhub);
        return src === "openclaw-managed" &&
          reqStr(ch, "status") === "linked" &&
          reqBool(ch, "valid") === true &&
          reqStr(ch, "ownerHandle") === "pumblus" &&
          reqStr(ch, "slug") === "okf-harness"
          ? ok()
          : bad("integration-identity-mismatch");
      },
    },
  },
];

export function nativeIntegrationProfile(id: NativeIntegrationId): NativeIntegrationProfile {
  const p = supportedNativeIntegrationProfiles.find((e) => e.id === id);
  if (!p) throw new Error(`Unsupported native integration: ${id}`);
  return p;
}

export function verifyNativeIntegration(
  definition: NativeIntegrationVerificationDefinition,
  probeResults: readonly NativeIntegrationProbeResult[],
): NativeIntegrationVerificationResult {
  const unavail = (
    reason: "probe-command-unavailable" | "probe-command-failed" | "probe-output-incompatible",
    exitCode?: number,
  ): NativeIntegrationVerificationResult => ({
    outcome: "unavailable",
    reason,
    expectedIdentity: definition.expectedIdentity,
    ...(exitCode === undefined ? {} : { exitCode }),
  });
  for (let i = 0; i < definition.commands.length; i += 1) {
    const r = probeResults[i];
    if (r === undefined || r.exitCode === undefined) return unavail("probe-command-unavailable");
    if (r.exitCode !== 0) return unavail("probe-command-failed", r.exitCode);
  }
  if (probeResults.length !== definition.commands.length)
    return unavail("probe-output-incompatible");
  try {
    return {
      ...definition.parse(probeResults.map((r) => r.stdout)),
      expectedIdentity: definition.expectedIdentity,
    };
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
export const referenceTemplatePaths = [
  "setup.md",
  "check.md",
  "ingest.md",
  "reconcile.md",
  "answer.md",
  "graph.md",
] as const;
export const bootstrapReferenceTemplatePaths = ["setup.md", "discovery.md", "repair.md"] as const;
export const oldWorkflowSkillNames = [
  "okf-harness-init",
  "okf-harness-ingest",
  "okf-harness-query",
  "okf-harness-maintain",
] as const;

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

export type BootstrapRenderProfile = {
  description: string;
  compatibility: string;
  intentAgent: string;
  inferSubjects: string;
  agentTargetClause: string;
  agentsTarget: string;
  guidanceWrite: string;
  workspaceInvocation: string;
  freshSession: string;
  repairIntent: string;
  repairAgentTargetClause: string;
  repairInvokedGuidance: string;
  currentGuidanceState: string;
  managedGuidance: string;
  guidanceMissingState: string;
};
export type BootstrapAgentProfile = BootstrapRenderProfile & {
  label: string;
  command: string;
  routePrefix: string;
  targetDirectoryEnv?: string;
  targetDirectory: string;
  stateDirectoryEnv: string;
  stateDirectory: string;
};

const hostSuffix =
  "Use when the user asks to create, find, select, repair, check, ingest into, reconcile, answer from, or graph an OKF Harness workspace. Do not use for generic Markdown editing, repository maintenance, repository dependency graphs, or non-OKF knowledge-base work.";

function hostRenderProfile(
  label: string,
  routePrefix: string,
  agentsTarget: BootstrapAgent,
  sessionNoun: string,
): BootstrapRenderProfile {
  return {
    compatibility: `Designed for ${label} with local shell and npx access. The Harness runtime is resolved through the launcher.`,
    description: `Unified OKF Harness entrypoint for ${label}. ${hostSuffix}`,
    intentAgent: ` for ${label}`,
    inferSubjects: "the display name, target folder, and current agent",
    agentTargetClause: `The current agent is \`${agentsTarget}\`; use \`--agents ${agentsTarget}\` unless the user explicitly asks for additional clients.`,
    agentsTarget,
    guidanceWrite: `${label} workspace-local guidance created by the runtime's \`init --agents ${agentsTarget}\` operation.`,
    workspaceInvocation: `\`${routePrefix}${skillName}\``,
    freshSession: `a fresh ${label} ${sessionNoun}`,
    repairIntent: `Install or repair ${label} workspace-local guidance for a selected OKF Harness workspace.`,
    repairAgentTargetClause: `Repair only ${label} unless the user explicitly asks for another agent.`,
    repairInvokedGuidance: `${label} workspace-local guidance`,
    currentGuidanceState: `current ${label} guidance`,
    managedGuidance: `${label} workspace guidance`,
    guidanceMissingState: `${label} workspace-local guidance`,
  };
}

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
