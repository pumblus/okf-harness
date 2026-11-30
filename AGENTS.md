# OKF Harness

An agent-first, local-first, terminal-native harness for maintaining OKF-compatible LLM Wikis through coding agents. Unified agent entrypoint: `okf-harness`; CLI alias: `okfh`. Shared engineering skills and issue/domain conventions live in `../dev-home/`.

## Toolchain & Boundaries

- **Package manager & runtime:** `pnpm` 11 (not `npm`), Node >= 22. Run root scripts with `-w` from any directory: `pnpm -w run test`, `pnpm -w run typecheck`, `pnpm -w run lint` (Biome + `docs:llms:check`), `pnpm -w run build`.
- **Package layering:** `packages/core` stays free of imports from sibling packages; `packages/cli` bridges `core` and `agent-pack`, exposing `--json` across commands.
- **Immutable fixtures:** keep `examples/*/raw/sources/` untouched; register a new raw source instead of editing an existing one.

## Context Pointers

- **Finishing any change** → run the [verify loop](docs/agents/verify.md).
- **User-facing text, `okfh` CLI contracts, workflows, or cross-package/feature changes** → read [docs/agents/read-before-write.md](docs/agents/read-before-write.md) (routes to `CONTEXT.md`, `docs/CLI.md`, `docs/WORKFLOWS.md`, `docs/adr/`, `docs/ROADMAP.md`).
- **Opening a PR** → read [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/agents/guardrails.md](docs/agents/guardrails.md).
- **Preparing or validating a public release** → read [docs/agents/release.md](docs/agents/release.md).
- **GitHub issues, triage labels, or ADR workflow** → read `../dev-home/docs/issue-tracker.md`, `../dev-home/docs/triage-labels.md`, and `../dev-home/docs/domain.md` (this repo's product glossary is `CONTEXT.md`).
