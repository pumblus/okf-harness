# OKF Harness CLI

npm 包名为 `@okf-harness/cli`。安装后可用 `okfh` 命令，也提供了 `okf-harness` 这个更长的别名。文档统一使用 `okfh`。

[English](../CLI.md) | 中文

## 直接运行

多数用户应使用 [README](../../README.zh-CN.md) 中的推荐 setup 流程。工作区会通过启动器运行自己固定的包版本。临时诊断可以使用：

```bash
npx --package @okf-harness/cli okfh doctor --json
```

这不会添加全局 `okfh` 命令。

普通使用环境要求：

- macOS、Windows 或 Linux
- Node.js 22 或更高版本
- 首次获取某个固定运行时版本时可访问 npm

参与仓库开发时额外需要 `pnpm`；用 `okfh doctor --dev --json` 检查开发环境。

普通首次设置应从 `@okf-harness/setup` 或原生智能体集成开始。通用 setup 会显示每个已选集成的只读验证命令与预期身份，且只有所有最终状态均为 `verified` 时才成功；出现 `failed` 或 `unavailable` 时会以非零状态退出。`--dry-run` 会显示同一份计划，但不执行探测。直接使用 CLI 不会写入统一宿主入口。

## 工作区规则

按知识领域、研究方向或隐私边界各建一个工作区（Workspace）。推荐父目录只是文档约定，OKF Harness 不会从这里解析隐藏的全局工作区。

| 环境 | 推荐父目录 |
|---|---|
| macOS 或 Linux shell | `$HOME/Documents/OKF Harness` |
| Windows PowerShell | `$env:USERPROFILE\Documents\OKF Harness` |
| Windows Command Prompt | `%USERPROFILE%\Documents\OKF Harness` |

大多数命令通过 `--workspace <path>` 或从当前目录向上查找最近的 `okfh.config.yaml` 来定位工作区。涉及修改资料来源的命令需要明确指定工作区路径，避免把文件注册到错误的文件夹。

## JSON 格式

支持 `--json` 的命令返回统一格式：

```json
{
  "ok": true,
  "command": "status",
  "workspace": "/absolute/workspace/path",
  "data": {},
  "warnings": [],
  "next": []
}
```

失败时使用同样的格式，`ok` 为 `false`，并附带 `error` 对象。智能体（Agent）指引应依赖这个 JSON 约定，而不是解析人类可读的终端输出。

对于工作区的 `status` 和 `check`，`next` 会在可用时报告一个最高优先级的工作区下一步（Workspace next step）。这是面向人的下一步指引，用来告诉你接下来该让智能体做什么；它不是新命令、机器状态码或菜单。

## 命令

### doctor

检查 CLI 运行环境、Node.js、内置工作区恢复、运行平台、原生宿主 CLI 检测、统一宿主入口状态，以及可解析到工作区时的工作区就绪状态。`pnpm` 只在参与仓库开发时需要，并由 `--dev` 检查。

```bash
okfh doctor --json
okfh doctor --workspace "$HOME/Documents/OKF Harness/ai-research" --json
okfh doctor --dev --json
```

`doctor` 不会写入任何文件。对于没有 pin 的工作区，`workspace-runtime-pin` 检查会在 `details.adoptCommand` 中返回一个由可执行文件和参数组成的精确对象，通过 `npx` 运行 `@okf-harness/cli@0.8.1`，无需全局 `okfh`。

JSON 输出中，`data.checks` 仍保留兼容用的扁平列表。`data.groups` 会把检查拆成 `runtime`、`nativeIntegrations`、`legacyBootstrapFallback` 和 `workspace`。历史键 `legacyBootstrapFallback` 报告 Claude Code 和 Codex 的宿主入口。`nativeIntegrations` 会把 `native-host-cli-*` 检测与 `native-integration-*` 验证分开：缺少宿主 CLI 时跳过验证，验证成功时通过，验证为 `failed` 或 `unavailable` 时发出警告，但不会使 doctor 整体失败。探测诊断只包含客户端、命令、结果、稳定原因、预期身份和相关退出码，绝不包含宿主原始输出。

### init

创建工作区，可选渲染工作区本地适配文件。当前 CLI 工作区适配器是 `codex` 和 `claude`；原生集成通过 setup 或各宿主包安装，不表示 `okfh init --agents` 已支持这些集成。

```bash
okfh init "$HOME/Documents/OKF Harness/ai-research" --name "AI Research" --agents codex --json
okfh init "$HOME/Documents/OKF Harness/ai-research" --name "AI Research" --agents claude --json
```

选项：

- `--name <name>` 必填。
- `--agents codex|claude|all|none|claude,codex` 必填，用来控制适配文件的渲染。
- `--dry-run` 返回计划的写入内容，不实际创建文件。

工作区恢复会自动建立，并作为内部机制保持隐藏。使用当前工作区本地智能体对应的适配器（Adapter）：Codex 使用 `codex`，Claude Code 使用 `claude`。只有明确需要两个工作区适配器时才使用 `all`。`none` 仅用于高级或开发场景。

### history

按从新到旧的顺序列出工作区完成记录。每条完成记录包含不透明的完成标识和已保存的判断。新工作区尚无完成记录，因此返回空列表并成功退出。

```bash
okfh history --workspace "$HOME/Documents/OKF Harness/ai-research" --json
```

JSON 数据位于 `data.completions`，每项格式为 `{ "id": "...", "judgment": "..." }`。

### checkpoint

在维护周期结束时创建一条持久的完成记录，只保存说明本次完成原因的判断。完成记录的其他信息都按需从工作区计算得出。在工作区恢复机制自动建立之前创建的旧工作区，会在首次 checkpoint 时自动建立恢复机制。

```bash
okfh checkpoint --judgment "已把来源修订并入 wiki。" --workspace "$HOME/Documents/OKF Harness/ai-research" --json
```

- `--judgment <text>` 必填，且不能为空白。

JSON 数据位于 `data.completion`，格式为 `{ "id": "...", "judgment": "..." }`。创建的完成记录随后会出现在 `okfh history` 中。

### restore

把工作区回退到某条既往完成记录时的状态，目标用 `okfh history` 返回的不透明完成标识指定。restore 可以回到任意一条完成记录，而不仅是最新一条；回退过程中经过的完成记录仍会列在 `okfh history` 中，因此可以来回移动。当工作区还有尚未纳入任何完成记录的改动时，restore 会拒绝执行。

```bash
okfh restore <completion-id> --workspace "$HOME/Documents/OKF Harness/ai-research" --json
```

JSON 数据位于 `data.completion`，即工作区回退到的那条完成记录。

### agent install

在已有工作区中安装或修复工作区本地适配文件。这个命令当前覆盖 `codex` 和 `claude` 适配器。

```bash
okfh agent install codex --workspace "$HOME/Documents/OKF Harness/ai-research" --json
okfh agent install claude --workspace "$HOME/Documents/OKF Harness/ai-research" --json
okfh agent install all --workspace "$HOME/Documents/OKF Harness/ai-research" --json
```

默认使用当前工作区适配器。只有明确需要两个工作区适配器时才使用 `all`。用 `--dry-run` 查看计划写入的内容。仅在检查冲突后使用 `--force`。

### bootstrap

用于 Claude Code 和 Codex 统一宿主级 `okf-harness` 技能的高级诊断和修复工具。命令名为兼容性保留；常规设置从 `@okf-harness/setup` 或原生智能体集成开始。

```bash
okfh bootstrap install --agents codex --json
okfh bootstrap install --agents claude --json
okfh bootstrap install --agents all --json
okfh bootstrap status --agents codex --json
okfh bootstrap repair --agents codex --json
okfh bootstrap uninstall --agents codex --json
```

使用 `--agents codex`、`--agents claude` 或 `--agents all`。`status` 会报告 `missing`、`installed`、`version-drifted`、`unmanaged-conflict` 或 `unwritable-target`。`install` 和 `repair` 会创建或更新受管理的 `okf-harness` 宿主技能，并删除已退役且受管理的 `okf-harness-bootstrap` 目录。遇到同名非受管理内容时拒绝覆盖；遇到不可读或不可写的宿主目标时报告状态而不是抛出通用错误。`uninstall` 只删除受管理的宿主文件。对写操作使用 `--dry-run --json` 可以查看计划写入或删除的文件。

### status

报告工作区初始化状态、Wiki 文件数量、概念数量、待整理收件箱文件、简要 check 状态、可用能力，以及现有 `next` 字段中的工作区下一步。

```bash
okfh status --workspace "$HOME/Documents/OKF Harness/ai-research" --json
```

`data.inbox` 会以 `{ "count": <n>, "files": [...] }` 返回 `paths.raw_inbox`（默认 `raw/inbox`，不含初始 `README.md` 与隐藏文件）下待整理的文件列表，仅包含工作区相对 POSIX 路径、字节大小和 ISO-8601 修改时间。收件箱文件不会被视为已注册原始资料，也不会自动注册。存在待整理文件时，人类可读输出会额外显示 `Inbox: <n> pending file(s)`。人类可读输出中如果有下一步，`status` 会把第一条显示为 `Next: ...`。当前 CLI 可用能力包括 `evidence`、`search`、`read` 和 `graph`。没有 `okfh query` 命令。

### check

检查 OKF 合规状态和 OKF Harness 可维护性。

```bash
okfh check --workspace "$HOME/Documents/OKF Harness/ai-research" --json
```

`check` 在 `data.status` 下返回三种状态之一：

- `ready`：OKF 合规通过，Harness lint 没有发现问题。
- `needs_attention`：OKF 合规通过，但 Harness lint 发现可维护性或证据完整性问题。
- `blocked`：OKF 合规失败，工作区不是 OKF 可读取状态。

JSON 响应会在 `data.okfVersion` 中报告 OKF version，目前固定为 `0.1`。OKF 合规结果放在 `data.okfConformance`，Harness lint 结果放在 `data.harnessLint`，已提升来源的对账封印状态放在 `data.currency`。Currency 仅供报告，不影响 status 或退出码。只有当工作区校验没有错误发现且没有已提升来源存在悬置对账时，`data.currency.sealed` 才为 `true`；否则为 `false`，并由 `data.currency.diagnostics` 列出确定性的错误代码。`data.currency.promotedSources` 记录 wiki 已提升的来源数量；它仅供报告，不参与封印计算。人类可读视图在存在已提升来源且均已对账时显示 `Currency: sealed`；在工作区没有任何已提升来源时显示 `Currency: no promoted sources to reconcile`；未封印时显示 `Currency: not sealed (...)`，括号中列出受影响的来源文件名或诊断代码；如果 check 响应没有携带 currency 判定，则显示 `Currency: no currency verdict`，不会暗示通过。

`check` 使用与 `status` 相同的工作区下一步判断，并通过现有顶层 `next` 字段报告。人类可读输出中如果有下一步，`check` 会把第一条显示为 `Next: ...`。

`ready` 和 `needs_attention` 的顶层 `ok` 为 `true`，退出码为 `0`。`blocked` 的顶层 `ok` 为 `false`，退出码非 `0`。

### adopt-runtime

把当前运行的 Harness 运行时版本记录为工作区运行时 pin，即允许写入该工作区的确切运行时版本。该命令不接受版本参数：`okfh init` 已经会为新工作区写入 pin，这个命令用于给 pin 出现之前创建的工作区补上一个。

```bash
okfh adopt-runtime --workspace "$HOME/Documents/OKF Harness/ai-research" --json
okfh adopt-runtime --workspace "$HOME/Documents/OKF Harness/ai-research" --dry-run --json
```

JSON 载荷会报告 `data.runtime.version` 和 `data.state`，`state` 取值为 `recorded`、`already-pinned` 或 `would-record`。已经带有 pin 的工作区不会被改动，因此可以安全地重复执行；`--dry-run` 只报告将要记录的 pin，不写入文件。pin 是 `okfh.config.yaml` 中 `runtime` 块内的确切版本号，与顶层 `version` 键相互独立，后者仍然是工作区格式版本。pin 格式错误或配置文件不可读时会报告 `CONFIG_INVALID`，并且不写入任何内容。`okfh doctor` 会报告 pin，缺失时在检查详情中给出这条命令，两种情况都不会让检查失败。

### source add

将本地文件、URL 指针或不可变文本快照注册为资料来源。

```bash
okfh source add ~/Downloads/paper.pdf --workspace "$HOME/Documents/OKF Harness/ai-research" --json
okfh source add https://example.com/article --workspace "$HOME/Documents/OKF Harness/ai-research" --json
okfh source add --text "# Captured Article..." --title "Captured Article" --source-url https://example.com/article --original-filename article.md --workspace "$HOME/Documents/OKF Harness/ai-research" --json
```

文件来源会被复制到 `raw/sources/YYYY/MM/` 下，并在 `.okfh/manifest.jsonl` 中记录 SHA-256 哈希。URL 来源将 URL 记录为来源指针。当前 CLI 不会自动抓取网页内容。

如需把宿主已抓取的文本内容作为不可变 Markdown 原始资料写入 `raw/sources/YYYY/MM/`，可传入 `--text <text>`，并可搭配 `--title <title>`、`--source-url <url>`（仅允许 `http:` 或 `https:`）以及 `--original-filename <filename>`（自动清洗为不含本机绝对路径的安全文件名）。`--source-url`、`--title` 和 `--original-filename` 也可与本地文件路径组合使用，但 `--source-url` 不能与纯 URL 指针混用，`--text` 不能与位置参数路径或 URL 混用。

用 `--dry-run` 查看计划注册的来源记录，不实际写入。

### source reconcile

记录智能体已完成一次疑似来源修订的对账。

```bash
okfh source reconcile src_20260615_0001 src_20260615_0002 --note "已根据修订更新受影响的概念文档。" --workspace "$HOME/Documents/OKF Harness/ai-research" --json
```

第一个来源 ID 是先前版本，第二个是其修订版本。`--note` 必填，用于记录智能体的判断。成功的 JSON 输出会在 `data.acknowledgement` 中返回已记录的条目。Manifest 必须支持这条准确的疑似修订边；该对账记录不会覆盖后续修订。

### source list

列出已注册的来源记录。

```bash
okfh source list --workspace "$HOME/Documents/OKF Harness/ai-research" --json
```

### ingest plan

为智能体生成一份确定性的清单，指导如何将已注册的来源整理到 Wiki 中。

```bash
okfh ingest plan src_20260615_0001 --workspace "$HOME/Documents/OKF Harness/ai-research" --json
```

整理计划（Ingest plan）仅使用元数据。智能体在撰写 Wiki 内容之前必须读取来源正文。

JSON 数据包含：

- `recommendedReferencePath`：该注册来源对应的参考文档路径。
- `candidateConcepts`：最多五个可能受该来源影响的现有非参考内容页。候选项包含 `id`、`path`、`type`、可选 `title` 和机械性的 `reason`，不包含置信度或语义相关性分数。
- `suggestedNewConcept`：不适用时会省略。出现时，它是一个仅由元数据派生的 `Topic` 建议，包含 `title`、`path`、`type` 和 `reason`。CLI 不会创建该文件。
- `nextStep`：一条可以交给智能体的面向人的下一步提示。

### search

搜索 Wiki 中已整理的概念文档。不会搜索原始资料。

```bash
okfh search "LLM Wiki" --workspace "$HOME/Documents/OKF Harness/ai-research" --json
okfh search "type:Topic LLM Wiki" --workspace "$HOME/Documents/OKF Harness/ai-research" --limit 20 --json
```

支持的过滤条件：

- `type:<value>`
- `tag:<value>`
- `path:<prefix>`

搜索结果是指向候选文档的卡片，不是最终证据。回答前优先使用 `evidence` 准备受控证据摘要。

### evidence

从已整理的 Wiki 概念文档准备长度受控的证据摘要（Evidence Brief）。它不会直接回答问题，也不会搜索原始资料。

```bash
okfh evidence "LLM Wiki" --workspace "$HOME/Documents/OKF Harness/ai-research" --json
okfh evidence "LLM Wiki" --workspace "$HOME/Documents/OKF Harness/ai-research" --budget compact --json
okfh evidence "LLM Wiki" --workspace "$HOME/Documents/OKF Harness/ai-research" --max-chars 120000 --json
```

选项：

- `--budget compact|standard|large` 选择确定性的证据文本字符预算。当模型或智能体客户端上下文窗口大约为 256k、400k、1M 时，可分别选择 compact、standard、large。这只是选择建议，不是 token 估算，也不保证完整 JSON 一定放得进上下文窗口。
- `--max-chars <number>` 用显式证据文本字符上限覆盖 preset。

JSON 数据会回显问题，并返回 `budget`、选中的 `evidence`、轻量 `candidates`、`seals`、`limits` 和短 `guidance`。只要工作区可读取，空证据就是成功结果：普通的无匹配结果会包含 `NO_MATCHES`；如果结果全部被封存，`ok` 仍为 `true`，但不会返回受损文档。

只有在无匹配结果上，`guidance` 才会多出一条字符串，允许智能体提出把答案回写进 Wiki，作为一个概念页面。这条字符串出现即代表许可；没有结构化的回写字段，也没有回写命令。全部被封存的结果、被截断的摘要和普通匹配结果都不会带上它，因此回写既不能绕过封存，也不会重复 Wiki 已经收录的内容。

当已登记来源缺失、哈希发生漂移，或参考文档指向未登记来源时，evidence 会拒绝返回该参考文档及直接引用它的概念。仅引用已封存概念的下一跳概念仍可使用。被封存文档也会从 `candidates` 中排除，因此同一工作区内无关的文档仍可返回。如果配置无效或来源清单损坏，导致这些链条无法计算，evidence 会拒绝返回所有概念文档。OKF 合规发现仍会产生 blocked 结果。

每条 `seals` 记录都包含条件 `code`、`sealed` 中的受影响概念 ID，以及只陈述事实的 `basis`。带锚点的封存还会包含来源锚点（已登记时为 `sourceId` 和 `sourcePath`）；工作区级封存会省略这两个来源字段。封存记录不包含修复建议。人类可读输出会显示相同的封存字段。`limits` 现在只报告无匹配或截断等机械边界；这些来源完整性状态由 `seals` 承载，不再使用 `WORKSPACE_RISK`。

剩余证据是否足够回答，由智能体判断。证据项会在 `provenance` 下保留溯源指针：引用、引用问题、参考页面、来源 ID，以及可安全展示的来源清单（source manifest）元数据。常规问答使用 evidence 返回的已整理 `wiki/` 摘录，不读取 `raw/` 原始资料正文。

证据项被截断时，它的 `range` 会包含 `contentLength`、`returnedChars` 和 `truncated`，`continuationCues` 会给出带 `--offset` 和 `--limit` 的受控 `okfh read` 命令。`search` 和 `read` 是更底层的工具，用于调试检索、查看候选文档，或执行一次受控续读。

### read

按概念 ID、路径或 `index` 读取 Wiki 文档，输出长度受控。

```bash
okfh read index --workspace "$HOME/Documents/OKF Harness/ai-research" --json
okfh read topics/llm-wiki --workspace "$HOME/Documents/OKF Harness/ai-research" --json
okfh read wiki/topics/llm-wiki.md --workspace "$HOME/Documents/OKF Harness/ai-research" --json
```

选项：

- `--section <heading>` 按标题读取指定段落
- `--section-id <id>` 按稳定段落 ID 读取
- `--offset <number> --limit <number>` 按范围读取
- `--full` 显式请求完整读取（仍受上限控制）

内容被截断时，JSON 响应会告知智能体如何继续。

`wiki/log.md` 不属于工作区，`log` 也不是可读取的目标。工作区历史不是 Wiki 知识，因此不能作为证据引用；请改用 `okfh history`。在该文件被移除之前创建的工作区可能仍留有它，但它同样不可读取。

### graph

构建反向链接数据和自包含的本地 HTML 图谱报告。

```bash
okfh graph --workspace "$HOME/Documents/OKF Harness/ai-research" --json
okfh graph --workspace "$HOME/Documents/OKF Harness/ai-research" --open --json
```

报告写入 `.okfh/reports/graph.html`。图谱不会上传任何数据。

`--open` 会请求操作系统用默认浏览器或 HTML 处理程序打开报告。如果 Linux 环境没有图形界面（GUI）或 opener 命令，OKF Harness 仍会写入报告，并返回清楚的错误，提示你手动打开 HTML 文件。

## 退出行为

成功的命令返回退出码 `0`。验证失败、工作区问题或来源命令失败会返回非零退出码，带 `--json` 时 JSON 中包含 `ok: false`。对于 `check`，`ready` 和 `needs_attention` 退出 `0`；`blocked` 退出非 `0`。

## 从源码安装（开发者）

用于仓库开发：

```bash
pnpm install
pnpm build
node packages/cli/dist/main.js doctor --json
```
