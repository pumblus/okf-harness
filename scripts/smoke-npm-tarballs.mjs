#!/usr/bin/env node
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nativePkgName = "@pumblus/okf-harness";
const nativePkgDir = "packages/native-integration";
const publishablePackages = [
  ["@okf-harness/core", "packages/core", "okf-harness-core-"],
  ["@okf-harness/agent-pack", "packages/agent-pack", "okf-harness-agent-pack-"],
  ["@okf-harness/cli", "packages/cli", "okf-harness-cli-"],
  ["@okf-harness/setup", "packages/setup", "okf-harness-setup-"],
  [nativePkgName, nativePkgDir, "pumblus-okf-harness-"],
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
  await main(parseArgs(process.argv.slice(2)));

function parseArgs(argv) {
  let skipBuild = false;
  let packOnlyDir;
  let tarballsDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip-build") skipBuild = true;
    else if (arg === "--pack-only") packOnlyDir = argv[++i];
    else if (arg.startsWith("--pack-only=")) packOnlyDir = arg.slice("--pack-only=".length);
    else if (arg === "--tarballs-dir") tarballsDir = argv[++i];
    else if (arg.startsWith("--tarballs-dir=")) tarballsDir = arg.slice("--tarballs-dir=".length);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return {
    skipBuild,
    packOnlyDir: packOnlyDir ? path.resolve(packOnlyDir) : undefined,
    tarballsDir: tarballsDir ? path.resolve(tarballsDir) : undefined,
  };
}

async function main(opts) {
  if (!opts.skipBuild && !opts.tarballsDir) {
    const buildArgs = [
      "--recursive",
      "--filter",
      "@okf-harness/*",
      "--filter",
      nativePkgName,
      "build",
    ];
    await run("pnpm", buildArgs, { cwd: repoRoot, stdio: "inherit" });
  }

  if (opts.packOnlyDir) {
    await mkdir(opts.packOnlyDir, { recursive: true });
    await packAllTarballs(opts.packOnlyDir);
    console.log(`packed tarballs to ${opts.packOnlyDir}`);
    return;
  }

  const tempRoot = await mkdtemp(path.join(tmpdir(), "okfh-tarball-smoke-"));
  const [
    packDir,
    installDir,
    npmCacheDir,
    bHome,
    bCodex,
    bClaude,
    bootHome,
    bootCodex,
    bootClaude,
  ] = [
    "packs",
    "install",
    "npm-cache",
    "bootstrap-home",
    "codex-state",
    "claude-home",
    "boot-home",
    "boot-codex",
    "boot-claude",
  ].map((n) => path.join(tempRoot, n));
  let keepTemp = process.env.OKFH_KEEP_SMOKE_TMP === "1";

  try {
    await Promise.all(
      [
        packDir,
        installDir,
        npmCacheDir,
        bHome,
        bCodex,
        bClaude,
        bootHome,
        bootCodex,
        bootClaude,
      ].map((d) => mkdir(d, { recursive: true })),
    );
    await writeFile(path.join(installDir, "package.json"), '{"private":true,"type":"module"}\n');

    const { tarballs, hasYaml } = opts.tarballsDir
      ? await loadTarballsFromDir(opts.tarballsDir)
      : await packAllTarballs(packDir);

    if (shouldRunNativeHostSmoke()) await smokeNativeHosts(tempRoot);

    const isolatedPath = await buildIsolatedDoctorPath(process.env);
    const baseCleanEnv = {
      ...process.env,
      PATH: isolatedPath,
      ...(process.platform === "win32" ? { Path: isolatedPath } : {}),
    };
    delete baseCleanEnv.CI;

    const bEnv = {
      ...baseCleanEnv,
      CLAUDE_CONFIG_DIR: bClaude,
      CODEX_HOME: bCodex,
      HOME: bHome,
      USERPROFILE: bHome,
    };
    const bootEnv = {
      ...baseCleanEnv,
      CLAUDE_CONFIG_DIR: bootClaude,
      CODEX_HOME: bootCodex,
      HOME: bootHome,
      USERPROFILE: bootHome,
    };

    const installEnv = hasYaml ? { ...bEnv, npm_config_cache: npmCacheDir } : bEnv;
    await run(
      "npm",
      [
        "install",
        hasYaml ? "--offline" : "--prefer-offline",
        "--no-audit",
        "--no-fund",
        ...tarballs,
      ],
      { cwd: installDir, env: installEnv },
    );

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

    const setupEnv = {
      ...bEnv,
      PATH: path.dirname(process.execPath),
      ...(process.platform === "win32" ? { Path: path.dirname(process.execPath) } : {}),
    };
    const ws = path.join(tempRoot, "workspace");

    await Promise.all([
      assertCliAndNativePackages(installDir),
      (async () => {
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
      })(),
      ...["okfh", "okf-harness"].map(async (bin) => {
        const envp = await cliJson(["doctor", "--json"], bEnv, bin);
        if (
          !envp.ok ||
          envp.data?.summary?.fail !== 0 ||
          envp.data.checks.some((c) => c.id === "runtime-pnpm")
        )
          throw new Error(`${bin} doctor failed`);
        for (const g of ["runtime", "nativeIntegrations", "legacyBootstrapFallback"])
          if (!Array.isArray(envp.data?.groups?.[g]?.checks)) throw new Error(`missing ${g}`);
      }),
      (async () => {
        const devDoc = await cliJson(["doctor", "--dev", "--json"], bEnv);
        if (devDoc.data.checks.find((c) => c.id === "runtime-pnpm")?.status !== "pass")
          throw new Error("doctor --dev failed");
      })(),
      (async () => {
        for (const [act, state] of [
          ["install", "installed"],
          ["status", "installed"],
          ["uninstall", "missing"],
        ]) {
          const envp = await cliJson(["bootstrap", act, "--agents", "all", "--json"], bootEnv);
          for (const agent of ["codex", "claude"]) {
            const entry = envp.data?.agents?.find((x) => x?.agent === agent);
            if (!envp.ok || (entry?.status?.state ?? entry?.result?.status?.state) !== state)
              throw new Error(`bootstrap ${act} ${agent} failed`);
          }
          if (act === "install") {
            await Promise.all([
              assertSkill(
                path.join(bootHome, ".agents/skills/okf-harness/SKILL.md"),
                ver,
                "host",
                "codex",
              ),
              assertSkill(
                path.join(bootClaude, "skills/okf-harness/SKILL.md"),
                ver,
                "host",
                "claude",
              ),
            ]);
          }
        }
      })(),
      (async () => {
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
      })(),
    ]);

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

async function packAllTarballs(packDir) {
  const pkgTarballs = await Promise.all(
    publishablePackages.map(async ([pkgName, pkgDir]) => {
      const res = await run("npm", ["pack", "--pack-destination", packDir, "--json"], {
        cwd: path.join(repoRoot, pkgDir),
      });
      const packed = JSON.parse(res.stdout)[0];
      if (!packed?.filename) throw new Error(`npm pack failed for ${pkgName}`);
      assertPacked(pkgName, packed);
      return path.isAbsolute(packed.filename)
        ? packed.filename
        : path.join(packDir, packed.filename);
    }),
  );
  const yamlDir = await realpath(path.join(repoRoot, "packages/core/node_modules/yaml")).catch(
    () => undefined,
  );
  if (!yamlDir) return { tarballs: pkgTarballs, hasYaml: false };
  const yamlRes = await run("npm", ["pack", "--pack-destination", packDir, "--json"], {
    cwd: yamlDir,
  });
  const packedYaml = JSON.parse(yamlRes.stdout)[0];
  if (!packedYaml?.filename) return { tarballs: pkgTarballs, hasYaml: false };
  const yamlTarball = path.isAbsolute(packedYaml.filename)
    ? packedYaml.filename
    : path.join(packDir, packedYaml.filename);
  return { tarballs: [yamlTarball, ...pkgTarballs], hasYaml: true };
}

async function loadTarballsFromDir(dir) {
  const names = (await readdir(dir)).filter((n) => n.endsWith(".tgz")).sort();
  const matched = [];
  for (const [pkgName, , prefix] of publishablePackages) {
    const found = names.find((n) => n.startsWith(prefix));
    if (!found) throw new Error(`Missing pre-packed tarball for ${pkgName} in ${dir}`);
    matched.push(path.join(dir, found));
  }
  const yamlName = names.find((n) => n.startsWith("yaml-"));
  return {
    tarballs: yamlName ? [path.join(dir, yamlName), ...matched] : matched,
    hasYaml: yamlName !== undefined,
  };
}

async function buildIsolatedDoctorPath(baseEnv) {
  const rawPath = baseEnv.PATH ?? baseEnv.Path ?? "";
  const rawDirs = rawPath.split(path.delimiter).filter(Boolean);
  const dirs = new Set([path.dirname(process.execPath)]);
  const exts =
    process.platform === "win32"
      ? (baseEnv.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
      : [""];
  const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  for (const exe of ["git", "pnpm", "npm"]) {
    outer: for (const dir of rawDirs) {
      for (const ext of exts) {
        try {
          await access(path.join(dir, `${exe}${ext}`), mode);
          dirs.add(dir);
          break outer;
        } catch {
          // continue
        }
      }
    }
  }
  if (process.platform === "win32") {
    const sysRoot = baseEnv.SystemRoot ?? "C:\\Windows";
    dirs.add(path.win32.join(sysRoot, "System32"));
    dirs.add(sysRoot);
  } else {
    for (const d of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) dirs.add(d);
  }
  return [...dirs].join(path.delimiter);
}

function shouldRunNativeHostSmoke() {
  return (
    process.env.OKFH_NATIVE_HOST_SMOKE === "1" ||
    process.env.OKFH_OPENCODE_REGISTRY_SMOKE === "1" ||
    process.env.OKFH_PI_REGISTRY_SMOKE === "1" ||
    process.env.OKFH_HERMES_TAP_SMOKE === "1" ||
    process.env.OKFH_OPENCLAW_REGISTRY_SMOKE === "1"
  );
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
  const { version } = JSON.parse(
    await readFile(path.join(repoRoot, nativePkgDir, "package.json"), "utf8"),
  );
  const has = (cmd) =>
    run(cmd, ["--version"], { cwd: repoRoot }).then(
      () => true,
      () => false,
    );
  const [hasOpencode, hasPi] = await Promise.all([has("opencode"), has("pi")]);
  const published =
    hasOpencode || hasPi
      ? await run("npm", ["view", `${nativePkgName}@${version}`, "version"], {
          cwd: repoRoot,
        }).then(
          (r) => r.stdout.trim() === version,
          () => false,
        )
      : false;

  if (hasOpencode) {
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
  if (hasPi) {
    if (process.env.OKFH_PI_REGISTRY_SMOKE !== "1" && !published)
      throw new Error(`pi CLI found but ${nativePkgName}@${version} unpublished`);
    await run("pi", ["install", `npm:${nativePkgName}`], {
      cwd: tempRoot,
      env: (await hostEnv(tempRoot, "pi")).env,
    });
  }
  if (process.env.OKFH_HERMES_TAP_SMOKE === "1" && (await has("hermes"))) {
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
