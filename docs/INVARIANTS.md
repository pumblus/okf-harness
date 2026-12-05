# System Invariants & Property-Based Verification

OKF Harness models a workspace state as $W = (R^*, C, F_{\text{wiki}}, F_{\text{raw}}, M, L, G)$, where $R^* = \operatorname{realpath}(R)$ is the canonical workspace root, $C$ is `okfh.config.yaml`, $F_{\text{wiki}}$ is the OKF Markdown bundle, $F_{\text{raw}}$ is the immutable raw source store, $M$ is `.okfh/manifest.jsonl`, $L$ is `.okfh/reconciliation.jsonl`, and $G$ is the internal completion history.

Every invariant below is enforced by construction in `packages/*/src` and continuously verified by `fast-check` property suites (`packages/*/test/properties.test.ts`).

## 1. Path Containment & Isolation (`I1`–`I2`)

- **I1 (Workspace Realpath & Symlink Containment)**: `safeResolveWorkspacePath(R, p)` resolves `realpath` along existing ancestors, rejects `ELOOP` / dangling symlinks, and requires the resolved target to stay inside $R^*$. Registered raw sources additionally require lexical equality `realpath(join(R^*, entry.path)) === join(R^*, entry.path)` and `lstat.isFile()`, blocking both external (`CE-1`) and intra-workspace (`CE-1b`) symlinks.
- **I2 (Disjoint Workspace Roots)**: `initWorkspace(R)` walks every ancestor directory to filesystem root and rejects nested workspaces (`INIT_NESTED_WORKSPACE`) as well as non-empty targets (`INIT_NOT_EMPTY`) before writing any file.

## 2. OKF Bundle Structure & Parsing (`I3`–`I7`)

- **I3 (Concept ID Bijection)**: Within `bundle_root`, every non-reserved `.md` file maps injectively via $\phi(\text{bundlePath}) = \text{bundlePath}[0:|\text{bundlePath}|-3]$, eliminating prefix collisions on nested `wiki/wiki/...` directories (`CE-2`).
- **I4 (Idempotent Link Normalization)**: `resolveOkfLinkTarget(target, fromBundlePath)` normalizes root-anchored (`/`, `wiki/`) and relative links via `path.posix.normalize` and rejects any normalized target escaping the bundle root (`..` or `../`, `CE-3`).
- **I5 (Offset-Preserving Code-Fence Masking)**: `maskFencedCode(body)` replaces CommonMark fenced code blocks (`` ``` `` / `~~~`) with spaces while preserving byte/character offsets and line breaks (`|mask(B)| = |B|`), preventing code-block headings, links, or `# Citations` examples from polluting structural parsing (`CE-4`) and keeping fast-path YAML frontmatter parsing equivalent to `yaml.parse`.
- **I6 (Exact RFC 3629 UTF-8 Validity)**: `scanConcepts` decodes raw bytes once with `TextDecoder("utf-8", { fatal: true })`, accepting valid UTF-8 documents that contain literal `U+FFFD` (`CE-5`) while rejecting malformed byte sequences (`NON_UTF8_TARGET`).
- **I7 (Reserved File & Index Consistency)**: `index.md` and `log.md` are excluded from `concepts` and forbidden from declaring concept `type` frontmatter; `log.md` is unreadable via `read`, while subdirectory `index.md` targets resolve with `exists: true` (`CE-6`).

## 3. Source Ledger & Lineage Monotonicity (`I8`–`I11`)

- **I8 (Manifest Closure & Unbounded Sequence IDs)**: Source IDs follow `/^src_\d{8}_(?!0+$)\d{4,}$/`, remaining closed under `addSource` beyond 9,999 daily entries (`CE-7`), with unique `(id, path)` keys enforced on read.
- **I9 (Total Ingest Planning Over Valid Manifests)**: `parseManifestEntry` requires `kind: "url"` rows to carry valid `http:`/`https:` URLs and restricts `reference_concept` to `<wiki_root>/references/*.md`, making `createIngestPlan` total over valid manifests (`CE-8`).
- **I10 (Content-Addressed Idempotence & Dry-Run Purity)**: Identical file bytes or URLs reuse existing manifest entries without rewriting raw files; `--dry-run` across `init`, `source add`, `adopt-runtime`, `agent install`, and `bootstrap` performs zero filesystem mutations; concurrent `addSource` calls serialize via exclusive `wx` lockfile `.okfh/source-add.lock`.
- **I11 (Edge-Scoped Reconciliation Monotonicity)**: Clearing `(prior, revision)` in `.okfh/reconciliation.jsonl` (never inside `raw/`) acknowledges only that exact ordered pair; any subsequent distinct-hash revision $s_{m+1}$ reopens currency automatically.

## 4. Check Partition & Evidence Seals (`I12`–`I15`)

- **I12 (Tri-State Check Partition)**: `checkWorkspace` partitions findings into `blocked` (any `OKF_*` conformance error), `ready` (zero conformance and zero Harness lint findings), and `needs_attention` (zero conformance errors, $\ge 1$ Harness finding).
- **I13 (Currency Seal Soundness)**: `currency.sealed === true` holds only when zero error-severity diagnostics exist across config, scan, manifest, sources, references, and ledger, and zero promoted sources have unacknowledged revision edges.
- **I14 (Two-Hop Consumption Seal Soundness)**: `planEvidenceBrief` seals all 1-hop and 2-hop consumers—across `okfh.source_id`, `okfh.sources`, `# Citations` direct source IDs (`CE-9`), and reference links—prior to top-$k$ slicing, and seals the entire bundle when `CONFIG_INVALID` or `MANIFEST_INVALID` unanchors provenance.
- **I15 (Write-Back Gate)**: Ephemeral write-back guidance is emitted if and only if the workspace is readable, unanchored seals are absent, and pre-seal `totalMatches === 0`.

## 5. Bounded Query, Cache Coherence & CLI Totality (`I16`–`I18`)

- **I16 (Budget Conservation & Total Search Limits)**: `searchWorkspace` clamps all `limit` inputs (including `NaN` and `±Infinity`, `CE-11`) into `[1, 50]`; `planEvidenceBrief` guarantees `usedChars <= maxChars` and emits POSIX-quoted `--` continuation cues whenever truncated.
- **I17 (Racy-Safe Stat Cache Coherence)**: `scanConcepts` and `lintRegisteredSources` key caches by `(dev, ino, size, mtimeNs, ctimeNs)` with a 25ms `racy-git` safety window (`nowNs - mtimeNs > 25ms && nowNs - ctimeNs > 25ms`), guaranteeing equivalence to cold disk reads even under sub-millisecond same-size overwrites.
- **I18 (CLI Envelope Totality & Non-Destructive Recovery)**: `runCli` never rejects, validates integer flags strictly (`/^-?\d+$/`, `CE-13`), reports missing judgments cleanly (`JUDGMENT_REQUIRED`, `CE-12`), wraps git errors without leaking git terminology (`CE-14`), and preserves full `history` across backward and forward `restore` operations.
