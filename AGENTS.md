# OKF Harness

An agent-first, local-first, terminal-native harness for maintaining OKF-compatible LLM Wikis through coding agents. Unified agent entrypoint: `okf-harness`; CLI alias: `okfh`. Shared engineering skills and domain conventions live in `../dev-home/`.

## Toolchain & Boundaries

- **Package manager & runtime:** `pnpm` 11 (not `npm`), Node >= 22. Keep `-w` when running root scripts from any directory (without `-w` inside a package dir, `pnpm <script>` falls back to `pnpm exec`).
- **Package layering:** `packages/core` stays free of imports from sibling packages (enforced by `packages/core/test/layering.test.ts`); `packages/cli` bridges `core` and `agent-pack`, exposing `--json` across commands.

## Verify Loop

Run the smallest verifier while iterating; before calling any change done, pass all in order:

1. `pnpm -w run test` — add or update a test proving the change.
2. `pnpm -w run typecheck` — clean.
3. `pnpm -w run lint` — clean (Biome + `docs:llms:check`; required before PR).
4. CLI/workspace changes: `pnpm -w run build`, then exercise the built binary (`node packages/cli/dist/main.js check --workspace <ws> --json`).

## Context Pointers

- **Product language:** read [CONTEXT.md](CONTEXT.md) before writing user-facing text, prompts, or skills (use its terms, never its _Avoid_ list).
- **CLI contract & journeys:** read [docs/CLI.md](docs/CLI.md) (JSON shapes are agent contracts) and [docs/WORKFLOWS.md](docs/WORKFLOWS.md) before touching commands or user journeys.
- **Decisions, direction, & PRs:** read `docs/adr/`, [docs/ROADMAP.md](docs/ROADMAP.md), and [CONTRIBUTING.md](CONTRIBUTING.md); follow `../dev-home/docs/domain.md` for ADR workflow.
- **Public releases:** read [docs/agents/release.md](docs/agents/release.md) only when preparing or validating a release.

## Guardrails

- Keep credentials, tokens, and private absolute paths out of tracked files.
- Keep `examples/*/raw/sources/` and fixture raw sources untouched; register a new raw source instead of editing an existing one.
- Keep agent guidance (`packages/agent-pack` and `skills/`) in sync with the CLI behavior it describes.
- Scope each PR to one problem (include JSON command examples for CLI changes); leave version bumps, publishing, tagging, and releases to release work.
