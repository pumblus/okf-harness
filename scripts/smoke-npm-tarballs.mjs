#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nativePkgName = "@pumblus/okf-harness";
const nativePkgDir = "packages/native-integration";
const publishablePackages = [
  ["@okf-harness/core", "packages/core"],
  ["@okf-harness/agent-pack", "packages/agent-pack"],
  ["@okf-harness/cli", "packages/cli"],
  ["@okf-harness/setup", "packages/setup"],
  [nativePkgName, nativePkgDir],
];
const HOST_ENV_KEYS =
  "PATH Path SystemRoot ComSpec COMSPEC PATHEXT TEMP TMP TMPDIR HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy NPM_CONFIG_REGISTRY".split(
    " ",
  );

export const resolveLocalBinPath = (installDir, binName, runtimePlatform = process.platform) =>
  (runtimePlatform === "win32" ? path.win32 : path).join(
    installDir,
    "node_modules",
    ".bin",
    runtimePlatform === "win32" ? `${binName}.cmd` : binName,
  );

export function shouldRunWithShell(command, runtimePlatform = process.platform) {
  if (runtimePlatform !== "win32") return false;
  const exe = path.basename(command).toLowerCase();
  return exe === "npm" || exe === "pnpm" || exe.endsWith(".cmd");
}

export function buildNativeHostSmokeEnv(baseEnv, paths) {
  const env = {};
  for (const k of HOST_ENV_KEYS) if (baseEnv[k] !== undefined) env[k] = baseEnv[k];
  return Object.assign(env, {
    HOME: paths.home,
    USERPROFILE: paths.home,
    XDG_CACHE_HOME: paths.xdgCacheHome,
    XDG_CONFIG_HOME: paths.xdgConfigHome,
    XDG_DATA_HOME: paths.xdgDataHome,
    ...(paths.opencodeConfigDir === undefined
      ? {}
      : { OPENCODE_CONFIG_DIR: paths.opencodeConfigDir }),
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();

async function main() {
  const tempRoot = await mkdtemp(path.join(tmpdir(), "okfh-tarball-smoke-"));
  const [packDir, installDir, bHome, bCodex, bClaude] = [
    "packs",
    "install",
    "bootstrap-home",
    "codex-state",
    "claude-home",
  ].map((n) => path.join(tempRoot, n));
  let keepTemp = process.env.OKFH_KEEP_SMOKE_TMP === "1";

  try {
    await Promise.all(
      [packDir, installDir, bHome, bCodex, bClaude].map((d) => mkdir(d, { recursive: true })),
    );
    const buildArgs = [
      "--recursive",
      "--filter",
      "@okf-harness/*",
      "--filter",
      nativePkgName,
      "build",
    ];
    await run("pnpm", buildArgs, { cwd: repoRoot, stdio: "inherit" });
    await writeFile(path.join(installDir, "package.json"), '{"private":true,"type":"module"}\n');

    const bEnv = { ...process.env, CLAUDE_CONFIG_DIR: bClaude, CODEX_HOME: bCodex, HOME: bHome };
    delete bEnv.CI;

    const tarballs = [];
    for (const [pkgName, pkgDir] of publishablePackages) {
      const res = await run("npm", ["pack", "--pack-destination", packDir, "--json"], {
        cwd: path.join(repoRoot, pkgDir),
      });
      const packed = JSON.parse(res.stdout)[0];
      if (!packed?.filename) throw new Error(`npm pack failed for ${pkgName}`);
      assertPacked(pkgName, packed);
      tarballs.push(
        path.isAbsolute(packed.filename) ? packed.filename : path.join(packDir, packed.filename),
      );
    }

    const forbidden =
      /\b(?:brew|apt|yum|dnf|nvm|winget|choco|scoop)\b|\bokfh\b|workspace|bootstrap|plugin|codex|claude|opencode|hermes|openclaw/i;
    for (const name of ["install.sh", "install.ps1"]) {
      const txt = await readFile(path.join(repoRoot, name), "utf8");
      if (!txt.includes("@okf-harness/setup@latest") || forbidden.test(txt))
        throw new Error(`${name} must stay a thin setup launcher`);
    }
    await smokeNativeHosts(tempRoot);
    await run("npm", ["install", "--no-audit", "--no-fund", ...tarballs], {
      cwd: installDir,
      env: bEnv,
    });
    await assertCliAndNativePackages(installDir);
    const ver = JSON.parse(
      await readFile(
        path.join(installDir, "node_modules/@okf-harness/agent-pack/package.json"),
        "utf8",
      ),
    ).version;
    for (const f of [
      path.join(bHome, ".agents/skills/okf-harness/SKILL.md"),
      path.join(bClaude, "skills/okf-harness/SKILL.md"),
    ]) {
      const exists = await readFile(f, "utf8").then(
        () => true,
        () => false,
      );
      if (exists) throw new Error(`Expected missing: ${f}`);
    }

    const cliRun = (args, env = bEnv, bin = "okfh") =>
      runPkgBin(installDir, "@okf-harness/cli", bin, args, env);
    const cliJson = async (args, env = bEnv, bin = "okfh") =>
      JSON.parse((await cliRun(args, env, bin)).stdout);

    const setupEnv = { ...bEnv, PATH: path.dirname(process.execPath) };
    const setupPlan = await runPkgBin(
      installDir,
      "@okf-harness/setup",
      "okf-harness-setup",
      ["--dry-run"],
      setupEnv,
    );
    if (
      !setupPlan.stdout.includes("OKF Harness Setup plan") ||
      !setupPlan.stdout.includes("Dry run:")
    )
      throw new Error("setup dry-run failed");

    for (const bin of ["okfh", "okf-harness"]) {
      const envp = await cliJson(["doctor", "--json"], bEnv, bin);
      if (
        !envp.ok ||
        envp.data?.summary?.fail !== 0 ||
        envp.data.checks.some((c) => c.id === "runtime-pnpm")
      )
        throw new Error(`${bin} doctor failed`);
      for (const g of ["runtime", "nativeIntegrations", "legacyBootstrapFallback"])
        if (!Array.isArray(envp.data?.groups?.[g]?.checks)) throw new Error(`missing ${g}`);
    }
    const devDoc = await cliJson(["doctor", "--dev", "--json"]);
    if (devDoc.data.checks.find((c) => c.id === "runtime-pnpm")?.status !== "pass")
      throw new Error("doctor --dev failed");

    for (const [act, state] of [
      ["install", "installed"],
      ["status", "installed"],
      ["uninstall", "missing"],
    ]) {
      const envp = await cliJson(["bootstrap", act, "--agents", "all", "--json"]);
      for (const agent of ["codex", "claude"]) {
        const entry = envp.data?.agents?.find((x) => x?.agent === agent);
        if (!envp.ok || (entry?.status?.state ?? entry?.result?.status?.state) !== state)
          throw new Error(`bootstrap ${act} ${agent} failed`);
      }
      if (act === "install") {
        await assertSkill(
          path.join(bHome, ".agents/skills/okf-harness/SKILL.md"),
          ver,
          "host",
          "codex",
        );
        await assertSkill(path.join(bClaude, "skills/okf-harness/SKILL.md"), ver, "host", "claude");
      }
    }

    const ws = path.join(tempRoot, "workspace");
    await cliRun(["init", ws, "--name", "Smoke Workspace", "--agents", "codex", "--json"]);
    await assertSkill(path.join(ws, ".agents/skills/okf-harness/SKILL.md"), ver);
    await cliRun(["agent", "install", "claude", "--workspace", ws, "--json"]);
    await assertSkill(path.join(ws, ".claude/skills/okf-harness/SKILL.md"), ver);
    await writeFile(
      path.join(ws, "wiki/index.md"),
      '---\nokf_version: "0.1"\n---\n# Smoke\n\n- [LLM Wiki](topics/llm-wiki.md)\n',
      "utf8",
    );
    if (!(await cliJson(["check", "--workspace", ws, "--json"])).ok)
      throw new Error("check failed");

    const oldCustom = path.join(ws, ".agents/skills/okf-harness-query");
    const oldManaged = path.join(ws, ".claude/skills/okf-harness-init");
    await Promise.all([oldCustom, oldManaged].map((d) => mkdir(d, { recursive: true })));
    await Promise.all([
      writeFile(path.join(oldCustom, "SKILL.md"), "---\nname: okf-harness-query\n---\n", "utf8"),
      writeFile(path.join(oldCustom, "notes.md"), "custom\n", "utf8"),
      writeFile(
        path.join(oldManaged, "SKILL.md"),
        '---\nname: okf-harness-init\nmetadata:\n  okf-harness-managed: "true"\n---\n',
        "utf8",
      ),
      writeFile(path.join(oldManaged, "extra.md"), "keep\n", "utf8"),
    ]);
    await cliRun(["agent", "install", "all", "--workspace", ws, "--json"]);
    const bkEntries = await readdir(path.join(ws, ".okfh/backups/agent-skills"), {
      recursive: true,
      withFileTypes: true,
    });
    const backups = bkEntries
      .filter((e) => e.isFile())
      .map((e) => path.join(e.parentPath, e.name).split(path.sep).join("/"));
    for (const sfx of [
      ".agents/skills/okf-harness-query/notes.md",
      ".claude/skills/okf-harness-init/extra.md",
    ]) {
      if (!backups.some((v) => v.endsWith(sfx))) throw new Error(`missing backup ${sfx}`);
    }

    keepTemp = false;
    console.log("tarball smoke passed");
  } catch (e) {
    keepTemp = true;
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  } finally {
    if (!keepTemp) await rm(tempRoot, { force: true, recursive: true });
  }
}

async function hostEnv(tempRoot, prefix, withOpencode = false) {
  const dirs = {
    home: path.join(tempRoot, `${prefix}-home`),
    xdgConfigHome: path.join(tempRoot, `${prefix}-xdg-config`),
    xdgCacheHome: path.join(tempRoot, `${prefix}-xdg-cache`),
    xdgDataHome: path.join(tempRoot, `${prefix}-xdg-data`),
    ...(withOpencode ? { opencodeConfigDir: path.join(tempRoot, `${prefix}-config`) } : {}),
  };
  await Promise.all(Object.values(dirs).map((d) => mkdir(d, { recursive: true })));
  return { dirs, env: buildNativeHostSmokeEnv(process.env, dirs) };
}

async function smokeNativeHosts(tempRoot) {
  const hermesSkill = await readFile(path.join(repoRoot, "skills/okf-harness/SKILL.md"), "utf8");
  const { version } = JSON.parse(
    await readFile(path.join(repoRoot, nativePkgDir, "package.json"), "utf8"),
  );
  for (const exp of [
    "name: okf-harness",
    "hermes:",
    'okf-harness-entrypoint: "host"',
    "npx @okf-harness/setup@latest launch",
    `@okf-harness/cli@${version} okfh init`,
  ]) {
    if (!hermesSkill.includes(exp)) throw new Error(`Hermes tap skill missing ${exp}`);
  }
  const published = await run("npm", ["view", `${nativePkgName}@${version}`, "version"], {
    cwd: repoRoot,
  }).then(
    (r) => r.stdout.trim() === version,
    () => false,
  );
  const has = (cmd) =>
    run(cmd, ["--version"], { cwd: repoRoot }).then(
      () => true,
      () => false,
    );

  if (await has("opencode")) {
    const { dirs, env } = await hostEnv(tempRoot, "opencode", true);
    const spec =
      process.env.OKFH_OPENCODE_REGISTRY_SMOKE === "1" || published
        ? nativePkgName
        : path.join(repoRoot, nativePkgDir);
    await run("opencode", ["plugin", spec, "--global"], { cwd: tempRoot, env });
    const cfgPaths = [
      path.join(dirs.opencodeConfigDir, "opencode.json"),
      path.join(dirs.xdgConfigHome, "opencode/opencode.json"),
      path.join(dirs.home, ".config/opencode/opencode.json"),
    ];
    const hits = await Promise.all(
      cfgPaths.map((f) =>
        readFile(f, "utf8").then(
          (t) => t.includes(spec),
          () => false,
        ),
      ),
    );
    if (!hits.some(Boolean)) throw new Error(`OpenCode global config missing ${spec}`);
  }
  if (await has("pi")) {
    if (process.env.OKFH_PI_REGISTRY_SMOKE !== "1" && !published)
      throw new Error(`pi CLI found but ${nativePkgName}@${version} unpublished`);
    await run("pi", ["install", `npm:${nativePkgName}`], {
      cwd: tempRoot,
      env: (await hostEnv(tempRoot, "pi")).env,
    });
  }
  if ((await has("hermes")) && process.env.OKFH_HERMES_TAP_SMOKE === "1") {
    const { env } = await hostEnv(tempRoot, "hermes");
    await run("hermes", ["skills", "tap", "add", "pumblus/okf-harness"], { cwd: tempRoot, env });
    await run("hermes", ["skills", "install", "pumblus/okf-harness/okf-harness"], {
      cwd: tempRoot,
      env,
    });
  }
  if (await has("openclaw")) {
    const target =
      process.env.OKFH_OPENCLAW_REGISTRY_SMOKE === "1"
        ? nativePkgName
        : path.join(repoRoot, nativePkgDir, "skills/okf-harness");
    await run("openclaw", ["skills", "install", target, "--global"], {
      cwd: tempRoot,
      env: (await hostEnv(tempRoot, "openclaw")).env,
    });
  }
}

function assertPacked(pkgName, packed) {
  const files = new Set((packed.files ?? []).map((f) => f.path));
  if (
    pkgName === "@okf-harness/cli" &&
    (files.has("postinstall.mjs") || files.has("dist/postinstall.js"))
  )
    throw new Error("cli has postinstall");
  if (pkgName === nativePkgName) {
    for (const r of "package.json README.md dist/opencode.js dist/opencode.d.ts skills/okf-harness/SKILL.md".split(
      " ",
    )) {
      if (!files.has(r)) throw new Error(`missing ${r}`);
    }
    if (files.has("src/opencode.ts")) throw new Error("leaked src");
  }
}

async function assertCliAndNativePackages(installDir) {
  const natRoot = path.join(installDir, "node_modules/@pumblus/okf-harness");
  const { dirs, env } = await hostEnv(installDir, "opencode-eval", true);
  const modHref = JSON.stringify(pathToFileURL(path.join(natRoot, "dist/opencode.js")).href);
  await run(
    process.execPath,
    ["--input-type=module", "--eval", `const m = await import(${modHref}); await m.default();`],
    { cwd: installDir, env },
  );
  const skillTxt = await readFile(
    path.join(dirs.opencodeConfigDir, "skills/okf-harness/SKILL.md"),
    "utf8",
  );
  if (!skillTxt.includes('okf-harness-entrypoint: "host"')) throw new Error("opencode sync failed");
}

async function runPkgBin(installDir, pkgName, binName, args, env) {
  const pkgPath = path.join(installDir, "node_modules", ...pkgName.split("/"), "package.json");
  const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  if (pkg.bin?.[binName] !== "dist/main.js") throw new Error(`bad bin for ${binName}`);
  return run(resolveLocalBinPath(installDir, binName), args, { cwd: installDir, env });
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: shouldRunWithShell(command),
      stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c) => {
      stdout += c;
    });
    child.stderr?.on("data", (c) => {
      stderr += c;
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve({ stdout, stderr })
        : reject(new Error(`${command} exited ${code}\n${stdout}\n${stderr}`)),
    );
  });
}

async function assertSkill(skillPath, version, entrypoint = "workspace", agent) {
  const txt = await readFile(skillPath, "utf8");
  if (
    !txt.includes(`okf-harness-version: "${version}"`) ||
    !txt.includes('okf-harness-managed: "true"') ||
    !txt.includes(`okf-harness-entrypoint: "${entrypoint}"`) ||
    (entrypoint === "host" && !txt.includes(`okf-harness-agent: "${agent ?? "codex"}"`))
  ) {
    throw new Error(`Invalid skill: ${skillPath}`);
  }
}
