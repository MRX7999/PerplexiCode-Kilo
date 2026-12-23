<div align="center">

# PerplexiCode Kilo

<img src="docs/visuals/hero.png" alt="PerplexiCode Kilo: one agent core for the IDE and pcode CLI, with MCP integrations and configurable approvals" width="100%" />

[![Release](https://img.shields.io/github/v/release/MRX7999/PerplexiCode-Kilo?label=release&color=20b8cd)](https://github.com/MRX7999/PerplexiCode-Kilo/releases/latest)
[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code%20Marketplace-4.6.0-007acc)](https://marketplace.visualstudio.com/items?itemName=MRX7999.perplexicode-kilo)
[![Open VSX](https://img.shields.io/open-vsx/v/MRX7999/perplexicode-kilo?label=Open%20VSX&color=a60ee5)](https://open-vsx.org/extension/MRX7999/perplexicode-kilo)
[![Open VSX downloads](https://img.shields.io/open-vsx/dt/MRX7999/perplexicode-kilo?label=installs&color=5eead4)](https://open-vsx.org/extension/MRX7999/perplexicode-kilo)
[![CI](https://img.shields.io/github/actions/workflow/status/MRX7999/PerplexiCode-Kilo/ci.yml?branch=master&label=CI)](https://github.com/MRX7999/PerplexiCode-Kilo/actions/workflows/ci.yml)
[![Downloads](https://img.shields.io/github/downloads/MRX7999/PerplexiCode-Kilo/total?color=8a63d2)](https://github.com/MRX7999/PerplexiCode-Kilo/releases)
[![VS Code](https://img.shields.io/badge/VS%20Code-%E2%89%A51.85-007acc)](https://code.visualstudio.com/)
[![Antigravity IDE](https://img.shields.io/badge/Antigravity%20IDE-supported-4285f4)](https://antigravity.google/download)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

[Overview](#features) · [Install](#install) · [Context layers · 4.6](#46-context-layers) · [One thread · 4.5.2](#452-one-thread) · [Message limit · 4.5.1](#451-message-limit) · [Windows parity · 4.5](#45-windows-parity) · [Multi-Model Routing · 4.4](#44-multi-model-routing) · [Full Auto · 4.2](#42-full-auto) · [Auto Skill · 4.1](#41-auto-skill) · [What's new in 4.0](#40-remote-core-lsp-repl--quick-edit) · [3.5–3.8](#38-mcp-oauth-slash-prompts--cross-model-review) · [Interface & agents](#31-agents-skills--presets) · [MCP catalog](#34-mcp-catalog-security-and-parrot-os) · [MCP & compute](#33-mcp-servers-and-compute-modes) · [CLI](#30-headless-core--pcode-cli) · [Models](#models) · [Commands](#commands-and-shortcuts) · [Settings](#settings) · [Migrating to 4.0](#migrating-to-40) · [Build](#build-from-source) · [Help](#troubleshooting)

[Core reference](docs/CORE-3.0.md) · [Security policy & threat model](SECURITY.md) · [Security & Parrot OS guide](docs/MCP-SECURITY-PARROT.md)

</div>

<img src="docs/visuals/platform-map.png" alt="Platform map: the IDE and pcode CLI share an agent core that connects Perplexity sessions or OpenAI-compatible endpoints, workspace tools, MCP servers and session journals" width="100%" />

<a id="features"></a>
<a id="modes"></a>
<a id="how-it-works"></a>
<details>
<summary><strong>Overview</strong> · Capabilities, modes and the shared agent loop</summary>

### Features

**A Kilo Code-style autonomous coding agent for Antigravity IDE and VS Code, powered by your Perplexity Pro / Max subscription.**

Plan, write, run and debug code with GPT-6.2 Sol, Claude Opus 5.5, Gemini 4 Carbon, Grok 4.7 and 120+ more Perplexity models. No API keys. Run the same agent core in the editor, in the terminal as `pcode`, or as a remote daemon on a build box — your Perplexity session never leaves your machine.

| | |
| --- | --- |
| **Agent loop** | The model works step by step with tools, sees each result and continues until the task is done — the way [Kilo Code](https://github.com/Kilo-Org/kilocode) works. |
| **Six modes** | Code, Architect, Ask, Debug, Orchestrator and Review, each with its own prompt and tool permissions. |
| **Diff approvals** | Every edit is shown as an inline diff with **Save** / **Reject**; commands get **Run** / **Reject**. |
| **Auto-approve** | Separate toggles for reads, writes, commands (allow and deny prefixes), mode switches, subtasks, todo updates and retries, plus a request limit. |
| **Full Auto** | One switch for unattended tasks: nothing waits for approval, the agent answers its own questions, gathers skills and finishes. Guardrails are refused instead of asked. |
| **Checkpoints** | A checkpoint after every edit with one-click **Restore**. |
| **Context mentions** | `@repo` (structural symbol/import/test map), `@/path/to/file`, `@/folder/`, `@problems`, `@git-changes`, `@selection`. |
| **Editor actions** | Explain / Fix / Improve / Add to Context from the context menu and lightbulb quick fixes; terminal selection to context. |
| **Workspace rules** | Loads `AGENTS.md`, `.kilocode/rules`, `.roo/rules`, `.clinerules` and `~/.kilocode/rules`. |
| **Task UI** | Todo list with progress, streaming Markdown, reasoning blocks, tool cards, terminal output, follow-up suggestions, prompt enhancer. |
| **History** | Searchable task history; reopen, delete or export past tasks. |
| **Commit messages** | Generates a commit message from staged changes in the Source Control view. |
| **Multi-account** | Several Perplexity accounts with quota display and automatic failover. |
| **Remote core** (4.0) | `pcode serve` runs the agent core as a daemon on a `0600` Unix socket or a token-protected WebSocket. The IDE connects as a client; model calls stay on the IDE machine. See [4.0](#40-remote-core-lsp-repl--quick-edit). |
| **`lsp` tool** (4.0) | Go to definition, find references, hover and diagnostics for the agent — VS Code language providers in the IDE, `.lsp.json` servers in the CLI. |
| **Quick Edit** (4.0) | `Cmd/Ctrl+I` on a selection: describe the change and watch it stream into a side-by-side diff before you apply it. |
| **REPL upgrades** (4.0) | `!<command>` runs a local command and adds its output to the context, `/rewind` rolls back files *and* the conversation, long commands show a live timer. |
| **Model catalog updates** (4.0) | `pcode models update` / **Update Model Catalog from Repository** pulls a SHA-256 verified model list without waiting for a release; the bundled snapshot stays as the fallback. |
| **MCP OAuth & `/server:skill`** (3.8) | OAuth 2.0 + PKCE sign-in for remote MCP servers, MCP prompts in the `/` menu, argument-level permission rules and an optional cross-model review before completion. See [3.8](#38-mcp-oauth-slash-prompts--cross-model-review). |
| **Worktrees & parallel subagents** (3.7) | Run a task in an isolated git worktree, review the result card, then **Apply** or **Discard** — nothing is merged or pushed for you. Orchestrator runs subagents in parallel. See [3.7](#37-worktree-isolation--parallel-subagents). |
| **Context intelligence** (3.6) | `@repo` structural map, new-error diagnostics after every edit, a live Context Inspector and structured auto-compaction. See [3.6](#36-context-intelligence). |
| **Reliability & hardening** (3.5) | Safe resume, visible task state and model route, SSRF-safe `web_fetch`, a segment-level shell parser, verified installers and a redacted diagnostics bundle. See [3.5](#35-reliability--security-hardening). |
| **MCP servers** (3.3) | Connect Claude Code style MCP servers (stdio, HTTP, SSE) from `.mcp.json`, `~/.claude.json` and settings. Their tools, resources and prompts are available to the agent with `mcp__server__tool` permission rules. See [3.3](#33-mcp-servers-and-compute-modes). |
| **Compute modes** (3.3) | Pick how Perplexity runs the request: Search, Computer harness (Light / Standard / High / Ultra), Deep Research or Labs, with automatic fallback when your plan does not include a mode. |
| **Agents, Skills & Presets** (3.1) | One-click subagents and skills from a built-in catalog, and task presets that set the mode, subagent and prompt for common jobs. See [below](#31-agents-skills--presets). |
| **`pcode` CLI** (3.0) | The same agent core in the terminal, Claude Code style. See [3.0](#30-headless-core--pcode-cli). |

### Modes

| Mode | Purpose | Tools |
| --- | --- | --- |
| **Code** | Write, modify and refactor code | read, edit, command, modes |
| **Architect** | Plan and design before implementation | read, edit Markdown only, modes |
| **Ask** | Answers and explanations | read |
| **Debug** | Systematic diagnosis and fixes | read, edit, command, modes |
| **Orchestrator** | Split work into subtasks across modes | modes, subtasks |
| **Review** | Review local changes before you commit | read, command, modes |

Agent tools: `read_file`, `list_files`, `search_files`, `glob_files`, `list_code_definition_names`, `apply_diff`, `write_to_file`, `insert_content`, `search_and_replace`, `execute_command`, `web_fetch`, `lsp`, `use_mcp_tool`, `access_mcp_resource`, `list_mcp_resources`, `ask_followup_question`, `attempt_completion`, `switch_mode`, `new_task`, `update_todo_list`.

### How it works

1. You describe a task; PerplexiCode builds a system prompt for the active mode with tool descriptions, workspace rules, the file list and your `@` mentions.
2. The prompt goes to Perplexity through your web session, using the selected model (and Thinking variant, if enabled).
3. The reply is parsed for one XML tool call. Reads run immediately if auto-approved; edits and commands wait for **Save** / **Run** unless auto-approved.
4. The tool result is sent back as the next message, and the loop continues until `attempt_completion`.
5. Perplexity thread follow-ups are used when possible: agent instructions, workspace rules and the project map open the thread, the task and every later step get messages of their own (see [4.6](#46-context-layers)). If a follow-up fails, the conversation is resent into a new thread, and accounts fail over on quota or auth errors.
6. Every request shows its route — requested mode and model → what actually answered, and why. A dropped stream is retried without applying an edit or running a command twice.

</details>

<img src="docs/visuals/interface-tour.png" alt="Cropped Chromium component-harness views with sample data: review a code diff, choose a specialist subagent, and read MCP setup requirements. Not a live IDE." width="100%" />

<a id="install"></a>
<a id="from-the-extensions-view"></a>
<a id="one-line-install-from-github-releases"></a>
<a id="manual-install-with-the-antigravity-cli"></a>
<a id="install-from-the-editor-ui"></a>
<a id="after-installing"></a>
<a id="moving-from-perplexicode-1x--20"></a>
<a id="sign-in"></a>
<details>
<summary><strong>Install & sign in</strong> · Editor setup, migration and account storage</summary>

Extension ID: **`MRX7999.perplexicode-kilo`**

### From the Extensions view

VS Code: [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=MRX7999.perplexicode-kilo) — search for **PerplexiCode Kilo** in the Extensions view or run `code --install-extension MRX7999.perplexicode-kilo`.


Antigravity IDE, Cursor, Windsurf and VSCodium use [Open VSX](https://open-vsx.org/extension/MRX7999/perplexicode-kilo). Open the Extensions view (`Cmd/Ctrl+Shift+X`), search for **PerplexiCode Kilo** and click **Install**, or run:

```bash
antigravity-ide --install-extension MRX7999.perplexicode-kilo
```

### One-line install from GitHub Releases

**macOS / Linux** — installs the latest release into Antigravity IDE:

```bash
curl -fsSL https://raw.githubusercontent.com/MRX7999/PerplexiCode-Kilo/master/scripts/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/MRX7999/PerplexiCode-Kilo/master/scripts/install.ps1 | iex
```

Other editors: add `--ide code`, `--ide cursor`, `--ide windsurf` or `--ide all` (PowerShell: `-Ide code`):

```bash
curl -fsSL https://raw.githubusercontent.com/MRX7999/PerplexiCode-Kilo/master/scripts/install.sh | bash -s -- --ide all
```

The scripts download [`perplexicode-kilo.vsix`](https://github.com/MRX7999/PerplexiCode-Kilo/releases/latest/download/perplexicode-kilo.vsix) from the [latest release](https://github.com/MRX7999/PerplexiCode-Kilo/releases/latest), verify it against `SHA256SUMS.txt` from the same release (and stop on a mismatch), find the editor CLI on your `PATH` or inside the app bundle, install with `--force` and print the installed version. Read them first: [install.sh](scripts/install.sh), [install.ps1](scripts/install.ps1).

### Manual install with the Antigravity CLI

Download [`perplexicode-kilo.vsix`](https://github.com/MRX7999/PerplexiCode-Kilo/releases/latest/download/perplexicode-kilo.vsix), then:

```bash
# macOS — Antigravity IDE
"/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide" \
  --install-extension ~/Downloads/perplexicode-kilo.vsix --force

# Windows — Antigravity IDE
"%LOCALAPPDATA%\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension "%USERPROFILE%\Downloads\perplexicode-kilo.vsix" --force

# VS Code / Cursor / Windsurf
code --install-extension perplexicode-kilo.vsix --force
```

The CLI may print `antigravityAnalytics ... NOT registered` — that line is harmless.

### Install from the editor UI

Extensions view (`Cmd/Ctrl+Shift+X`) → `…` menu → **Install from VSIX…** → pick the downloaded file.

### After installing

1. Reload the window: `Cmd/Ctrl+Shift+P` → **Developer: Reload Window**.
2. Open the **PerplexiCode** icon in the activity bar.
3. Sign in (see below) and start a task.

### Moving from PerplexiCode 1.x / 2.0

Since 2.1.0 the extension has its own ID, `MRX7999.perplexicode-kilo` (it was `perplexicode.perplexicode`). Editors keep each extension's secrets separate, so accounts are moved once, with your confirmation:

1. Install PerplexiCode Kilo next to the old extension and reload the window.
2. Click **Import accounts** in the notification. A small bundled helper ([source](bridge/extension.js)) takes over the old ID — it has no UI and makes no network requests.
3. Reload again and confirm **Copy accounts** in the dialog. Sessions, CSRF tokens, cookies and the rotation strategy are copied locally; duplicates are skipped.
4. Click **Uninstall old extension**.

User settings `perplexicode.*` are copied to `perplexicodeKilo.*` automatically. You can rerun the import with **PerplexiCode: Import Accounts from PerplexiCode 1.x**.

### Sign in

Run **PerplexiCode: Add Perplexity Account** and pick one method:

| Method | How it works |
| --- | --- |
| **Import from Browser** (recommended) | Reads your existing `perplexity.ai` session from Chrome, Edge or Brave. |
| **Auto Login** | Opens a browser window, you log in, the session is captured. |
| **Manual Paste** | Paste the full `Cookie` header from DevTools → Network on [perplexity.ai](https://www.perplexity.ai). |

Sessions are kept in the editor's [SecretStorage](https://code.visualstudio.com/api/references/vscode-api#SecretStorage). You can add several accounts; requests are spread across them with **round-robin**, **least-used** or **failover-only** rotation.

</details>

<a id="46-context-layers"></a>
<details open>
<summary><strong>What's new · 4.6</strong> · Agent instructions and project files no longer share a message with your task</summary>

One Perplexity chat message holds about 40 000 characters. Until 4.5.2 the agent instructions (15k), `AGENTS.md`, the project map and the task had to fit into it together. An `AGENTS.md` of 14k did not, so the agent got its beginning, spent requests on the rest and had little room left for code. 4.6 keeps them apart. A new thread starts with a **setup message**: instructions, project rules in full, project map. Then the **task gets a message of its own**, and every later message carries only the latest result.

<img src="docs/visuals/context-layers.png" alt="What one 40 000-character message holds. 4.5.2: harness 15.3k, the beginning of AGENTS.md, project map 3.9k, 15.8k free for code. 4.6.0: a setup message of 32.4k once per thread with the harness, all of AGENTS.md and the map, then a task message with 3.4k used and 36.6k free. Reading 6 files of 300 lines takes 8 requests instead of 15; one request brings 300 lines of code instead of 150." width="100%" />

| | 4.5.2 | 4.6.0 |
| --- | --- | --- |
| Message with the task | 24 213 chars, the task is 89 of them | 3 422 chars |
| Free for code in that message | 15 787 chars | 36 578 chars |
| `AGENTS.md` of 13 859 chars | beginning and outline, the rest page by page | all of it, once per thread |
| Code in one request | 150 lines | 300 lines |
| Requests to read 6 files of 300 lines | 15 | 8, the setup included |
| The same when Perplexity drops the thread halfway | 17 | 9, two setups included |

<sub>Scripted task, no network: real agent loop and transport, simulated Perplexity, 96 files, project map on. Reproduce with `npm run bench:layers`.</sub>

<details>
<summary><strong>How a thread is laid out</strong> · setup, task, follow-ups</summary>

| Message | Carries | Size |
| --- | --- | --- |
| Setup, 1 to 3 messages | role, tools, MCP list, your instructions, project rules, project map; the model answers `READY` | ≤ 38 500 each |
| Task | the task, file list, `@` mentions; in a replacement thread also the summary and the latest steps | ≤ 38 500 |
| Follow-up | the latest tool result or your next message | one page ≤ 16 000, several reads together ≤ 38 500 |

- **When.** With `contextLayers: auto` the setup is used only if one message is too small: the rules exceed their inline budget, the instructions or the conversation would be cut, or the prompt reaches the auto-compaction threshold. A small project still goes out in one message.
- **What it costs.** Every setup message is a request and counts toward your Perplexity limits: 1 to 3 more per new thread. With a 14k `AGENTS.md` it is one, and it saves the two requests the agent spent on reading that file.
- **Fallback.** When Perplexity does not take the setup, the same step goes out as one self-contained message, as in 4.5.2.
- **Not used** with `contextStrategy: full`, with items excluded in the Context Inspector, in Computer, Deep Research and Labs modes and with OpenAI-compatible providers.

</details>

<details>
<summary><strong>What else changed</strong> · the task survives long sessions, lighter mode switches, larger pages</summary>

- **The task stays word for word.** Auto-compaction and a new thread used to keep about 200 characters of it. Now the task (up to 16 000 characters) and your later messages are carried over, next to the summary.
- **Nothing disappears without a trace.** Steps that do not fit into a new thread are summarized. A long line, such as a paragraph pasted from a document, is cut inside instead of being dropped.
- **Mode switch.** The thread gets what the new mode changes: role, new tools, limits and rules of that mode. The whole system prompt (~15k) is no longer repeated. A switch made while a request is running is not lost.
- **Larger pages.** Inside a thread one `read_file` page is up to 16 000 characters, in a self-contained message still 8 000. Files read in one step share the message by need: small ones take what they need, large ones split the rest.
- **`/compact`** sends a long transcript in parts. It used to go out as one message of up to 100 000 characters and lost its end. A finished task that waits for feedback is compacted at once; it used to take a second try.
- **Session refresh.** A request goes on after the session has been refreshed; it used to fail.
- **Context Inspector** shows which items are in the setup and how full the task message is.

</details>

<details>
<summary><strong>Settings</strong></summary>

| Setting | Default | CLI environment |
| --- | --- | --- |
| `perplexicodeKilo.agent.contextLayers` | `auto` (`auto`, `always`, `off`) | `PCODE_CONTEXT_LAYERS` |
| `perplexicodeKilo.agent.threadToolResultMaxChars` | `16000` (2 000 – 100 000) | `PCODE_THREAD_TOOL_RESULT_MAX_CHARS` |

`off` puts everything back into one message. `always` starts every new thread with a setup, even in a small project. A `toolResultMaxChars` below its default of 8 000 is a request for small pages and applies inside a thread too.

</details>

</details>

<a id="452-one-thread"></a>
<details>
<summary><strong>What's new · 4.5.2</strong> · One Perplexity thread per task: up to 100 messages or 200 000 characters (hotfix)</summary>

4.5.1 kept every message under 40 000 characters, but a task still opened a new Perplexity thread almost on every step: auto-compaction fired at ~31k and dropped the thread, a switch between routed models or modes did the same. Each new thread repeated the system prompt and the summary. 4.5.2 keeps one thread for the whole task and opens the next one only at whichever comes first: **100 messages** (`threadMaxMessages`) or **200 000 characters** sent and received (`threadContextChars`).

<img src="docs/visuals/thread-reuse.png" alt="Timeline of 21 requests: in 4.5.1 18 of them opened a new Perplexity thread, in 4.5.2 only the first one did. Three causes: auto-compaction at 80 percent of maxPromptChars, model routing, mode switch. Characters sent for the task dropped from 659k to 183k. At 100 messages or 200 000 characters, whichever comes first, the transcript becomes a structured summary and thread 2 continues." width="100%" />

| | 4.5.1 | 4.5.2 |
| --- | --- | --- |
| New Perplexity threads, 21 requests | 18 | 1 |
| Characters sent for the task | 659 357 | 182 650 |
| Largest message | 38 193 | 15 051 |
| Architect → Code → Debug on different models | new thread on every switch | same thread |

<sub>Scripted task, no network: real transport, 18 `read_file` calls of ~6k chars, routing architect / code / debug on different models. Reproduce with `npm run bench:threads`.</sub>

<details>
<summary><strong>What changed</strong> · three thread resets removed, one rotation rule added</summary>

- **Auto-compaction** now runs only for self-contained prompts (no live thread, `contextStrategy: full`, context exclusions). In a live thread the follow-up already carries only the new step, so there is nothing to compact.
- **Model routing.** A follow-up may go to another model of the same thread; the account and the search mode must still match. If Perplexity rejects the follow-up, the agent falls back to a full resend as before.
- **Mode switch** keeps the thread. The next follow-up starts with `[Mode switched to …]` and the new mode instructions, which replace the earlier ones.
- **Rotation.** The agent counts the messages and the characters of the thread (sent + received). When the thread has `threadMaxMessages` messages or the next message would cross `threadContextChars`, older turns become a structured summary and the task continues in a new thread; the chat shows a notice.
- Still start a new thread: manual `/compact`, checkpoint restore, excluded context, account failover, a broken thread.

</details>

<details>
<summary><strong>Settings</strong></summary>

| Setting | Default | CLI environment |
| --- | --- | --- |
| `perplexicodeKilo.agent.threadMaxMessages` | `100` (2 – 1 000) | `PCODE_THREAD_MAX_MESSAGES` |
| `perplexicodeKilo.agent.threadContextChars` | `200000` (40 000 – 2 000 000) | `PCODE_THREAD_CONTEXT_CHARS` |

One message still stays under `messageCharLimit`; `threadMaxMessages` and `threadContextChars` limit the whole thread, the first one reached starts a new thread. Lower them if long threads start to lose early context, raise them for long tasks.

</details>

</details>

<a id="451-message-limit"></a>
<details>
<summary><strong>What's new · 4.5.1</strong> · Every request fits one Perplexity message (hotfix)</summary>

One Perplexity chat message carries about **40 000 characters**; the rest is cut from the end by the platform. 4.5.0 planned against `maxPromptChars` = 60 000 and cut big blocks in the middle, so a long `AGENTS.md` lost its middle sections and the end of the task never reached the model. 4.5.1 plans every request inside one message and sends large content as documents the agent reads page by page.

<img src="docs/visuals/message-size-before-after.png" alt="Bar chart: full-context messages in 4.5.0 were 41.0k, 54.4k, 54.5k and 54.7k characters, over the 40 000 limit; in 4.5.1 they are 20.5k, 28.2k, 35.8k and 36.0k. Thread follow-ups dropped from 30.2k to 7.8k." width="100%" />

| | 4.5.0 | 4.5.1 |
| --- | --- | --- |
| Largest message | 54 688 chars, over the limit | 36 000 chars |
| Thread follow-up after `read_file` | 30 157 chars | 7 759 chars |
| Long `AGENTS.md` | middle cut, no notice | beginning + outline + path |
| Big tool output | middle cut | saved to disk, read by pages |

<sub>Scripted task, no network: 16 768-char AGENTS.md, 45 000-char pasted log, `read_file` of a 5 000-line file, `maxPromptChars` 60 000. Reproduce with `npm run bench:budget`.</sub>

<details>
<summary><strong>How one message is planned</strong> · system ≤ 55 %, conversation ≥ 45 %, reserve 1 500</summary>

<img src="docs/visuals/message-budget.png" alt="One 40 000-character message: system prompt at most 55 percent with rules at most 15 percent and @repo at most 12 percent, conversation at least 45 percent with one tool page at most 20 percent, 1 500 characters of reserve before the limit" width="100%" />

| Part | Share of the 38 500-char budget | When it is larger |
| --- | --- | --- |
| System prompt | ≤ 55 % · 21 175 | Cut from the end: MCP list → `@repo` → rules, each with a note where to continue |
| Rules (`AGENTS.md`, `CLAUDE.md`, `.kilocode/rules`, custom instructions) | ≤ 15 % · 5 775 | Beginning + outline with line numbers + `read_file` call |
| `@repo` map | ≤ 12 % · 4 620 | Shorter map |
| One tool result / `read_file` page | ≤ 20 % · 7 700 | Saved to `.perplexicode/context/`, pointer in the message |
| Conversation | ≥ 45 % | Older steps condensed, the first message capped at 45 % |
| Final guard | `messageCharLimit` | Trimmed and shown as a notice in the chat |

</details>

<details>
<summary><strong>Talking through documents</strong> · what the model sees instead of a 17k AGENTS.md</summary>

<img src="docs/visuals/context-documents.png" alt="Large inputs go through a budget gate; oversized ones stay on disk as the original rule file or a git-ignored copy in .perplexicode/context, and the message carries the beginning, an outline with line numbers and a read_file call. The agent then reads page by page." width="100%" />

```text
# Rules from AGENTS.md (16768 chars, 173 lines — beginning and outline shown; full text: read_file path="AGENTS.md"):
Outline:
  L1 # Project rules
  L5 ## Section 1
  L19 ## Section 2
  …
  L159 ## Section 12
# Project rules
RULE-HEAD: always run `npm test` before attempt_completion.
…
[... continues at line 55 of 173 in AGENTS.md ...]
```

- Rule files inside the workspace are read from their original path; rules from outside (global instructions) are copied to `.perplexicode/context/`.
- Saved outputs: `.perplexicode/context/*.txt`, a `.gitignore` with `*` is created there, the latest 60 files are kept, glob search skips the folder.
- `read_file` pages by characters even for explicit `start_line` / `end_line` and always names the next `start_line`.

</details>

<details>
<summary><strong>Settings</strong> · three new limits, new default for <code>maxPromptChars</code></summary>

| Setting | Default | CLI environment |
| --- | --- | --- |
| `perplexicodeKilo.agent.messageCharLimit` | `40000` | `PCODE_MESSAGE_CHAR_LIMIT` |
| `perplexicodeKilo.agent.toolResultMaxChars` | `8000` | `PCODE_TOOL_RESULT_MAX_CHARS` |
| `perplexicodeKilo.agent.rulesInlineMaxChars` | `6000` | `PCODE_RULES_INLINE_MAX_CHARS` |
| `perplexicodeKilo.agent.maxPromptChars` | `38500` (was `60000`) | `PCODE_MAX_PROMPT_CHARS` |

`maxPromptChars` is capped at `messageCharLimit − 1500`, so an old `60000` in your settings no longer pushes messages over the limit. If Perplexity changes its limit, change `messageCharLimit` only.

</details>

</details>

<a id="45-windows-parity"></a>
<details>
<summary><strong>What's new · 4.5</strong> · Windows parity (experimental, on by default)</summary>

On Windows the agent used to send every command to `cmd.exe` while telling the model it was in another shell, so multi-line commands ran only their first line, non-English output came back garbled, hooks written for `sh` did not run, and `pcode serve --socket` could not start. 4.5 fixes the bugs and adds a compatibility layer that is switched on by default and has no effect on macOS and Linux.

| With the layer on (default) | Details |
| --- | --- |
| **Real shell** | The first one found: Git Bash → PowerShell 7 (`pwsh`) → Windows PowerShell 5.1 → `cmd.exe`. WSL `bash.exe` is never picked. Force one with `PCODE_WINDOWS_SHELL=bash|pwsh|powershell|cmd` or a full path. |
| **Model knows the shell** | The system prompt names the shell that will really run the command and adds its syntax rules. |
| **Text stays readable** | Output is read as UTF-8 (PowerShell through `-EncodedCommand`, `cmd.exe` started under code page 65001); characters split between chunks are joined. |
| **Hooks** | Hook commands run through Git Bash `sh` when Git for Windows is installed; paths a hook prints as `/c/Users/...` are translated. |
| **`pcode serve --socket <path>`** | The path is mapped to a named pipe `\\.\pipe\perplexicode-<hash>`; server and client use the same `--socket` value. The bearer token is still required. |
| **MCP servers** | `%VAR%` and `~` in configs are expanded; a stopped server's whole process tree is ended. |
| **Rules** | `permissions` rules written for `git`, `npm`, `node`, `python`… also match `GIT.EXE`, `npm.cmd` and CRLF line ends. |

**Switch it off** (back to the 4.4 behaviour — bug and security fixes stay):

| Where | How |
| --- | --- |
| IDE | **Settings → Commands → Windows compatibility layer**, or `"perplexicodeKilo.agent.windowsCompat": false` |
| CLI | `pcode --no-windows-compat …` |
| Environment | `PCODE_WINDOWS_COMPAT=0` |
| `settings.json` | `"windowsCompat": false` in `~/.perplexicode/settings.json` or `.perplexicode/settings.json` |

The IDE setting and the CLI flag win over the environment variable, which wins over `settings.json`. `pcode doctor` prints the state, where it came from and the detected shell.

<details>
<summary><strong>Fixed regardless of the switch</strong> · security rules, protected files, BOM / CRLF, launchers, sign-in</summary>

Deny / ask rules and worktree confinement that Windows spellings could get around (`GIT.EXE push`, `cmd /c`, `pwsh -Command`, `git -C C:\…`, `cd /d`, `Set-Location`), protected files reached through `.MCP.JSON.`, 8.3 short names or alternate data streams, byte order marks and CRLF in edited files and JSON stores, `.cmd` launchers of MCP servers and language servers, DPAPI token storage and browser cookie reading, the sign-in URL cut at the first `&`, and `install.ps1` on Windows PowerShell 5.1. The full list is in [CHANGELOG.md](CHANGELOG.md).

</details>

Tested on a GitHub Actions `windows-latest` runner (unit, agent, core and CLI suites plus tests that start the real shells). Not yet tested by us inside a desktop IDE on Windows — please [open an issue](https://github.com/MRX7999/PerplexiCode-Kilo/issues) with `pcode doctor` output if something still behaves differently from macOS or Linux.

</details>

<a id="44-multi-model-routing"></a>
<details>
<summary><strong>What's new · 4.4</strong> · Multi-Model Action Routing (Multi-Agent Model Matrix)</summary>

Run each action with the model that fits it best — plan with a deep reasoning model, write code with your fastest accurate coder, delegate subtasks to a lightweight worker, review diffs with a second model family, and compact context cheaply.

| Action role | Used for |
| --- | --- |
| `architect` | Planning, specs, and architecture changes |
| `code` | Implementation, file edits, and build/test runs |
| `debug` | Root-cause analysis and bug fixes |
| `review` | Code review mode and pre-completion cross-model review |
| `ask` | Fast read-only Q&A and codebase explanations |
| `orchestrator` | Task decomposition and parallel delegation |
| `subtask` | Default model for spawned subagents (unless a `.md` subagent pins its own `model:`) |
| `quickEdit` | Inline selection edits (`Ctrl+Shift+K` / `Cmd+Shift+K`) |
| `compact` | Context summarization and compaction (`/compact`) |

**Presets & precedence.** Open **Settings → Models** (or run **PerplexiCode: Configure Multi-Model Action Routing**) and pick **Balanced (Pro)**, **Flagship (Max)**, or **Fast & Lean**, or customize each role's model, thinking toggle, and compute tier individually. Precedence is: custom `.md` subagent `model:` → matching action role → `subtask` fallback → default composer model picker.

**CLI & `settings.json`:**
```bash
# Apply a multi-agent preset for a headless or interactive run
pcode --model-routing-preset balanced "Refactor the auth middleware and add tests"

# Or override specific actions on the fly (role=model[:thinking][@compute])
pcode --model-route architect=gpt6_2_sol:thinking --model-route code=claude55sonnet --model-route review=geminineon:thinking

# Inside the interactive REPL
/route
/route preset flagship
/route debug=gpt6_2_astra:thinking
```

</details>

<a id="42-full-auto"></a>
<a id="whats-new-in-42"></a>
<details>
<summary><strong>What's new · 4.2</strong> · Full Auto: give it the task, it gathers skills, decides and finishes</summary>

<img src="docs/visuals/full-auto.png" alt="Full Auto flow: one prompt, find_skill and install with a clean scan only (max 3), work with no approvals and self-answered questions, finish with tests, lint, build and a list of assumptions. Runs without asking: commands including dynamic shell syntax, edits, MCP tools, web, subtasks. Refused, never asked: deny and ask rules, denied commands, sudo, protected configs, secrets, files outside the workspace. Stops by itself after 3 times the request limit, repeated API or tool errors, or the Stop button" width="100%" />

**Why it exists.** Auto-approve with every box ticked, **All commands (\*)** included, still stopped on some commands. A script like `for name in testssl.sh testssl; do if bin=$(command -v "$name"); then "$bin" --version; fi; done` runs a program whose name is only known at run time, so the shell parser cannot check it against the allow and deny lists and the rule `shell.unparseable` asks. The same happens with `case … esac`, shell functions, `[[ … ]]` and `{ …; }` groups. Protected configs and skill installs also always ask. That is the right default when you are watching, and it makes an unattended run impossible.

**Full Auto** is one switch for the other case: you give the task and leave.

| Without Full Auto | With Full Auto |
| --- | --- |
| Commands the parser cannot reduce to plain commands ask, even with `*` | They run |
| Edits, MCP tools, web fetches, mode switches and subtasks follow the auto-approve boxes | They run, whatever the boxes say |
| `ask_followup_question` waits for you | Answered by the agent: its own first suggestion, otherwise "decide and state the assumption". Every such answer is shown in the chat |
| A plain reply in the middle of a task waits for you | The agent is told to continue with a tool or finish |
| The request limit asks **Continue?** | Extended on its own twice (3 × `maxRequestsPerTask` in total), then the task stops and asks |
| API errors and repeated tool mistakes ask unless **Retry** is ticked | Retried up to 4 times, one automatic mistake recovery, then the task stops and asks |
| `find_skill` / `install_skill` need `autoSkills`, every install asks | Both tools are on (also in Orchestrator). Installs need no approval, with the limits below |
| A task preset with missing subagents or skills opens a dialog | The bundled subagents and skills are installed and the preset starts |

**Still refused.** These exist to get a human yes. With nobody to ask, Full Auto answers no, shows the refusal in the chat and tells the model the result is final (`[DENIED] [Full Auto] Not done: …`), so the task goes on by another route instead of hanging:

- `permissions.deny` rules, the built-in secrets list (`.env`, keys) and plan mode: unchanged, still denied.
- `permissions.ask` rules, commands that mention a secret, and hooks that answer `ask`.
- Denied command prefixes (`perplexicodeKilo.agent.deniedCommands`) and `sudo` without an explicit `sudo …` entry in the allowed commands.
- Wrapping does not help: deny rules, ask rules, denied prefixes and `sudo` are checked at every place a command can start, including `if … then`, loops, `$(…)`, `{ …; }`, `bash -c "…"` and `eval`. `if true; then git push; fi` is refused by `Bash(git push:*)`.
- Writes to agent, MCP and hooks configs (`.claude/**`, `.mcp.json`, `.perplexicode/settings*.json`, hooks), by an edit tool or a shell command. The agent cannot widen its own permissions.
- Edits outside the workspace, unless a permission rule allows the path.

**Skills.** The agent looks at the installed skills first. If none fits it calls `find_skill`, which now also lists matching skills from the bundled catalog as `catalog:<id>` (no download). `install_skill` then works without a prompt only when all of this holds: the source was returned by `find_skill` in this task (a link pasted from a web page or a file is refused), the [static scan](#41-auto-skill) verdict is **clean** (*review* and *blocked* are refused), and no more than 3 skills were installed in this task. Installs are pinned and recorded in `skills-lock.json` like manual ones; skill scripts are never run by the installer.

**Turn it on**

| Where | How |
| --- | --- |
| IDE | The **Full Auto** button next to *Auto-approve* above the composer, or **PerplexiCode: Toggle Full Auto**, or Settings → Auto-approve → **Full Auto**. A dialog confirms once per switch-on. An approval that is already waiting is released as soon as the switch is on |
| Setting | `perplexicodeKilo.agent.fullAuto` (default `false`). It is application-scoped: only your user settings can enable it, a workspace or a repository file cannot |
| CLI | `pcode --full-auto "migrate the tests to vitest and make them pass"`. `.perplexicode/settings.json` and `.claude/settings.json` cannot switch it on |

Full Auto does not commit, push or merge on its own initiative, but it will run whatever commands the task needs. Use it on a clean branch or with [worktree isolation](#37-worktree-isolation--parallel-subagents) (`--worktree`), keep `deniedCommands` up to date (for example `git push`), and read the result: it lists what ran, what passed and every assumption the agent made. The scan lowers the risk of a third-party skill, it does not remove it: a skill is instructions the agent will follow.

</details>

<a id="41-auto-skill"></a>
<a id="whats-new-in-41"></a>
<details>
<summary><strong>What's new · 4.1</strong> · Auto Skill: find and install skills from ClawHub, skills.sh and GitHub</summary>

<img src="docs/visuals/auto-skill.png" alt="Auto Skill flow: find on ClawHub or skills.sh, pin to a commit or archive, static scan (clean, review, blocked), approval that always asks; installed skills go to .perplexicode/skills with a skills-lock.json entry, declined installs write nothing, blocked skills are not installed" width="100%" />

Skills are the same `SKILL.md` folders Claude Code and [OpenClaw](https://docs.openclaw.ai/tools/skills) use. 4.1 can pull them from public registries instead of writing them by hand.

| Source | Spec | Example |
| --- | --- | --- |
| [ClawHub](https://clawhub.ai) | `clawhub:<owner>/<slug>` · `@owner/slug` · ClawHub URL | `clawhub:awspace/pdf` |
| [skills.sh](https://skills.sh) | `skills-sh:<owner>/<repo>/<skill>` · skills.sh URL | `skills-sh:anthropics/skills/pdf` |
| GitHub | `git:<owner>/<repo>[/<path>][@<ref>]` · `https://github.com/o/r/tree/<ref>/<path>` | `git:anthropics/skills/skills/docx@main` |
| URL | `https://…/SKILL.md` (single file) | |
| Local folder | `./path`, `~/path` (CLI and command only) | `./my-skills/release-notes` |

**What happens on install**

1. The source is resolved and **pinned**: GitHub refs become a commit SHA, ClawHub returns a versioned archive (or a pinned GitHub handoff). Files are downloaded into memory over an SSRF-checked connection (private addresses refused, redirects re-validated) with limits of 200 files, 8 MB in total and 2 MB per file; archive paths that leave the folder are rejected.
2. A **static scan** reads every text file — nothing is executed. *Blocked*: download piped to a shell, reading SSH / cloud credentials, uploading local files, reverse shells, `rm -rf ~`, crypto miners, text telling the agent to ignore instructions or skip approvals. *Review*: `sudo`, `eval` / `exec`, dumping all environment variables, changes to shell startup files or cron, hidden Unicode control characters, a ClawHub "suspicious" flag. Scripts are listed but never run.
3. You see the name, description, pinned source, file list and findings, and confirm. Blocked skills are not installed (CLI: `--allow-risky`, IDE: **Install anyway** after a second warning).
4. The folder is written to `.perplexicode/skills/<name>/` (project) or `~/.perplexicode/skills/<name>/` (global) and recorded in `skills-lock.json` next to it: source, pinned location, SHA-256 of the files, scan verdict and time.

**Agent: `find_skill` / `install_skill`** — with `perplexicodeKilo.agent.autoSkills` (or `pcode --auto-skills`) the agent can search the registries when no installed skill fits the task and propose one. `find_skill` follows the `web_fetch` approval setting; `install_skill` **always asks**, even with auto-approve or `bypassPermissions`, and is only offered in modes that can edit files. Off by default.

**IDE** — Library → Skills → **Online**: type a topic in the filter and press **Search online**, or **From source…** for a spec. **PerplexiCode: Install Skill from Source…** does the same from the Command Palette. Skills installed from a source show a ClawHub / skills.sh / GitHub badge.

**CLI**

```bash
pcode skills search pdf                              # ClawHub + skills.sh
pcode skills install skills-sh:anthropics/skills/pdf # shows files + scan, asks y/N
pcode skills install clawhub:awspace/pdf -g --as pdf-tools   # global, custom folder name
pcode skills update                                  # re-check sources, show the new scan, update on yes
pcode skills verify                                  # local edits vs skills-lock.json (exit 1 if changed)
pcode skills remove pdf
pcode --auto-skills "convert report.docx to PDF"     # let the agent find and propose a skill
```

GitHub allows 60 unauthenticated API requests per hour. Set `GITHUB_TOKEN` (or `GH_TOKEN`) in the environment to raise the limit; it is only sent to `api.github.com`.

</details>

<img src="docs/visuals/whats-new-4.png" alt="Road to 4.0: 3.5 reliability, 3.6 context, 3.7 isolation, 3.8 MCP and review, 4.0 remote core — 77% fewer read_file calls before the first edit, 63% smaller prompts, 133 models, 0 renamed settings" width="100%" />

<a id="40-remote-core-lsp-repl--quick-edit"></a>
<a id="whats-new-in-40"></a>
<details>
<summary><strong>What's new · 4.0</strong> · Remote core, LSP tool, REPL rewind, verified model catalog and Quick Edit</summary>

### Remote core — `pcode serve`

Run the agent core on another machine (a build server, a VM, a container) and drive it from your editor. File tools, commands and LSP run on the daemon; every model request is sent back to the IDE and goes to Perplexity from there. Cookies, CSRF tokens and session tokens are never sent over the wire — the daemon rejects any message that carries them (`RemoteSecurityViolationError`).

| | |
| --- | --- |
| **Unix socket** (default) | `~/.perplexicode/serve.sock`, created with `0600` permissions. |
| **WebSocket** | `--port <n>` (or `--ws` for a random port) on `127.0.0.1`; `--host` to change the interface. Every connection needs the bearer token, compared in constant time. |
| **Token** | `PCODE_SERVE_TOKEN`, `--token-env <VAR>`, `--token-stdin`, or a generated `~/.perplexicode/serve.token` (`0600`). `--token <value>` on the command line is refused with exit code `64`. |
| **IDE** | **PerplexiCode: Remote Core: Connect to pcode serve…** asks for the endpoint (`perplexicodeKilo.remote.url`) and the token, which is kept in SecretStorage. **Remote Core: Disconnect** returns to local mode. |
| **Trust** | Project hooks, MCP and LSP servers on the daemon start only for trusted folders (`--trust-project`). |

```bash
pcode serve                         # Unix socket, token written to ~/.perplexicode/serve.token
pcode serve --port 4190 --token-env PCODE_SERVE_TOKEN   # WebSocket on 127.0.0.1:4190
ssh -L 4190:127.0.0.1:4190 build-box                     # reach a remote daemon through SSH
```

<img src="docs/visuals/remote-core.png" alt="Remote core: the IDE keeps the Perplexity session and the serve token, talks to pcode serve over a 0600 Unix socket, a bearer-token WebSocket or an SSH tunnel; model calls return to the IDE through llm/complete; the daemon rejects session fields" width="100%" />

On start the daemon prints one `serve_ready` JSON line with the endpoint and the token source (never the token itself). To reach a daemon on another host, forward the socket or port over SSH instead of binding it to a public interface.

### `lsp` tool

The agent can ask the language server instead of grepping: `definition`, `references`, `hover` and `diagnostics`.

- **IDE** — uses VS Code's own providers for every language you have installed, no setup.
- **CLI / daemon** — reads stdio servers from `.lsp.json` (Claude Code format). Lookup order: `~/.perplexicode/lsp.json` → `~/.claude/.lsp.json` → `.perplexicode/lsp.json` → `.lsp.json`; project files need a trusted folder. Agent edits to `.lsp.json` always ask for confirmation.

```jsonc
// .lsp.json
{
  "servers": {
    "typescript": { "command": "typescript-language-server", "args": ["--stdio"], "extensions": [".ts", ".tsx"] },
    "python": { "command": "pyright-langserver", "args": ["--stdio"], "extensions": [".py"] }
  }
}
```

### REPL

| Input | What happens |
| --- | --- |
| `!npm test` | Runs the command locally and adds the command, exit code and output to the conversation, so the next prompt can refer to it. |
| `/rewind` · `/rewind list` · `/rewind 3` | Rolls back the workspace files (restores edited files, deletes files created after the checkpoint) **and** the session transcript to the latest or the chosen checkpoint. |
| long commands | After one second a live `⏱` timer shows elapsed time (`PCODE_COMMAND_TIMER_MS` changes the threshold). |

### Quick Edit — `Cmd/Ctrl+I`

Select code, press `Cmd+I` (macOS) or `Ctrl+I` (Windows / Linux) and describe the change. The new code streams into a side-by-side diff with `+added / -removed` counters; nothing is written until you click **Apply**. Cancel the progress notification to stop the request. **Add Selection to Chat** is now on `Cmd/Ctrl+Shift+I`.

### Model catalog without a release

`pcode models update` and **PerplexiCode: Update Model Catalog from Repository** download `bundledModelsConfig.json` and its `.sha256` from this repository, check the digest and only then switch to the new list. On a mismatch, broken JSON or a network error the built-in snapshot is used. Point `perplexicodeKilo.models.remoteCatalogUrl` / `remoteCatalogSha256Url` (CLI `--catalog-url` / `--sha256-url`) at your own fork if you maintain one.

### Nightly canary

[`.github/workflows/canary.yml`](.github/workflows/canary.yml) sends one minimal request every night (03:17 UTC) with a test account and opens or updates a “Nightly Perplexity SSE Canary Alert” issue if Perplexity's response format changes. Add the cookie of a test account as the repository secret `PPLX_CANARY_COOKIE`; without it the job is skipped, not failed. Issue text is redacted.

Upgrading from 3.x? Read [Migrating to 4.0](#migrating-to-40) — eleven behaviour changes, no renamed settings.

</details>

<a id="38-mcp-oauth-slash-prompts--cross-model-review"></a>
<details>
<summary><strong>MCP OAuth & review · 3.8</strong> · OAuth 2.0 + PKCE, <code>/server:skill</code>, argument rules and cross-model review</summary>

| | |
| --- | --- |
| **OAuth 2.0 + PKCE** | `pcode mcp login <server>` / `pcode mcp logout <server>`, or **OAuth Login** / **OAuth Logout** on an HTTP/SSE server card in **Library → MCP**. Discovers the authorization server (RFC 8414 / RFC 9728), registers a client when the server supports it (RFC 7591), and receives the code on a `127.0.0.1` loopback. Tokens live in VS Code SecretStorage or the OS keychain (macOS Keychain, `secret-tool`, Windows Credential Manager; a `0600` file on headless systems) and are refreshed on HTTP `401`. |
| **`/server:skill`** | Prompts published by connected MCP servers appear in the composer `/` menu and in the REPL as `/<server>:<prompt> [key="value" …]`. |
| **Argument rules** | `mcp__db__query(sql:SELECT *)`, `mcp__db__query(sql:*DROP*)`, `mcp__k8s__apply({"metadata":{"namespace":"prod*"}})`, `mcp__vault__read_resource(uri:secret://*)`. `deny` wins over `autoApprove.mcp` and `bypassPermissions`, and malformed arguments fail closed. |
| **Cross-model review** | Off by default. With `perplexicodeKilo.agent.crossModelReview` (CLI `--cross-review`) a model from a different family (Anthropic ↔ OpenAI ↔ Google ↔ xAI) reviews the git diff and the `verify` result before `attempt_completion` is accepted. Pick the reviewer with `crossModelReviewModel` / `--cross-review-model`. |

```jsonc
// .claude/settings.json
{
  "permissions": {
    "allow": ["mcp__db__query(sql:SELECT *)"],
    "deny":  ["mcp__db__query(sql:*DROP*)", "mcp__k8s__apply({\"metadata\":{\"namespace\":\"prod*\"}})"]
  }
}
```

<table>
  <tr>
    <td align="center"><img src="docs/images/mcp-oauth.png" width="400" alt="Library → MCP with OAuth Login and Logout on server cards" /><br /><sub>OAuth status and Login / Logout in Library → MCP</sub></td>
    <td align="center"><img src="docs/images/mcp-slash-prompt.png" width="400" alt="Composer slash menu with an MCP prompt /github:review_pr" /><br /><sub>An MCP prompt in the <code>/</code> menu</sub></td>
  </tr>
</table>

OAuth was tested against a local OAuth / PKCE test server, not against a specific vendor.

</details>

<a id="37-worktree-isolation--parallel-subagents"></a>
<details>
<summary><strong>Worktrees · 3.7</strong> · Isolated tasks, Apply / Discard, parallel subagents and CI exit codes</summary>

| | |
| --- | --- |
| **Isolated task** | `pcode -w [name]` / `--worktree`, REPL `/worktree`, or the **Worktree** pill in the composer (`perplexicodeKilo.agent.worktreeEnabled`). The task runs in a detached worktree from `HEAD`. Tools cannot leave it: `..`, symlinks, `git -C`, `--git-dir`, `GIT_DIR`, `cd` outside and `git push` are blocked. Uncommitted changes in your checkout trigger a warning first. |
| **Result card** | Changed files, the diff and the `verify` status, with **Apply** and **Discard**. Apply checks the patch first and writes to your working copy — no `merge`, `commit` or `push`. On a conflict nothing changes and the conflicting files are listed. CLI: `pcode worktree list \| apply <name> \| discard <name>`. |
| **Parallel subagents** | Consecutive `new_task` calls in Orchestrator mode run at the same time, up to `maxParallelSubtasks` (default `3`, CLI `--max-parallel-subtasks`). Read-only subagents share the main tree; each writing subagent gets its own worktree. |
| **Hooks** | `WorktreeCreate` and `WorktreeRemove` receive JSON on stdin, can block with exit code `2` or return a custom `worktreePath`. |
| **Exit codes** | `pcode -p` returns a fixed code per outcome — see the table in [Headless core & pcode CLI](#30-headless-core--pcode-cli). |

<img src="docs/visuals/worktree-flow.png" alt="Worktree flow: task, isolated tree with escapes and git push blocked, verify, result card, then Apply (patch checked, no commit or push), Discard, or Conflict (nothing changes, exit code 6)" width="100%" />

<table>
  <tr>
    <td align="center"><img src="docs/images/worktree-result.png" width="400" alt="Worktree result card with diff, verify status and Apply / Discard" /><br /><sub>Result card: diff, <code>verify</code>, Apply / Discard</sub></td>
    <td align="center"><img src="docs/images/worktree-conflict.png" width="400" alt="Apply stopped on a conflict, main tree unchanged, conflicting file listed" /><br /><sub>Apply stops on a conflict and lists the files</sub></td>
  </tr>
</table>

</details>

<a id="36-context-intelligence"></a>
<details>
<summary><strong>Context · 3.6</strong> · <code>@repo</code> map, post-edit diagnostics, Context Inspector and auto-compaction</summary>

| | |
| --- | --- |
| **`@repo`** | A structural map of the project — symbols and signatures (TypeScript, JavaScript, Python, Go, Rust), imports, who imports a file and its tests — with the active file and the current git diff first, inside a hard budget (`repoMapMaxChars`, default `6000`). No vector database. On the 24-task benchmark in `src/core/repoMapBench.ts` it cut `read_file` calls before the first edit from 4.29 to 1.00 and prompt size by 63% with the same `verify` pass rate. |
| **Diagnostics after edits** | After `apply_diff`, `write_to_file`, `search_and_replace` and `insert_content` the tool result lists only the errors and warnings the edit introduced. |
| **Context Inspector** | Eye button in the task header, `/context`, or **PerplexiCode: Inspect Task Context…** (REPL `/context [exclude\|include <id>]`): what is in the prompt, why, how many characters, what was compacted — and exclude any item from the next requests. |
| **Auto-compaction** | For self-contained prompts (no live Perplexity thread) at `autoCompactThreshold` × `maxPromptChars` (default 80%), and when a thread reaches `threadMaxMessages` or `threadContextChars`, older turns become a structured summary — changed files, checked hypotheses, constraints, todo status — while the task, your later messages, the system prompt and the last `autoCompactKeepSteps` steps stay verbatim as long as they fit. |
| **Rate limits** | Jittered exponential backoff and a per-account cap of `12` requests per minute (`perplexicodeKilo.rotation.maxRequestsPerMinute`, CLI `--max-rpm`). |

<img src="docs/visuals/repo-map-benchmark.png" alt="@repo benchmark on 24 tasks: read_file calls before the first edit 4.29 to 1.00, prompt characters 150,858 to 55,347, verify pass rate 100% to 100%" width="100%" />

<p align="center"><img src="docs/images/context-inspector.png" width="640" alt="Context Inspector: prompt budget, included blocks with reasons, compacted summary and per-item exclusion" /><br /><sub>Context Inspector</sub></p>

</details>

<a id="35-reliability--security-hardening"></a>
<details>
<summary><strong>Reliability & security · 3.5</strong> · Safe resume, task state, SSRF and shell hardening, diagnostics</summary>

| | |
| --- | --- |
| **Stream safety** | A repeated final chunk, a stream cut inside a tool call or a reconnect after an applied edit never apply an edit or run a command twice (covered by SSE replay tests). |
| **Safe resume** | A command interrupted before its exit code was recorded is marked *result not confirmed* (`command_unconfirmed`). After `pcode -c` / `-r` or reopening the task, the agent must inspect the workspace before it may run that command again. |
| **Task state** | A status card in the IDE and a status line in the CLI: waiting for approval, retrying, checking the result, or needs you — with the reason and the rule that caused it. |
| **Route line** | Each request shows requested mode/model → actual one and the reason (or *not reported* when Perplexity does not say). `stopOnFallback` (CLI `--stop-on-fallback`) stops instead of silently switching. |
| **`web_fetch` SSRF guard** | Loopback, RFC 1918, link-local, cloud metadata (`169.254.169.254`), CGNAT, ULA, `.localhost` / `.internal` are blocked, re-checked on every redirect. |
| **Shell parser** | Chains (`;`, `&&`, `\|\|`, `\|`, `&`), `env` wrappers and `bash -c` scripts are split and every segment is checked against allow / deny. Substitutions, `eval` and redirections always ask. |
| **Protected configs** | Edits to `.perplexicode/settings*.json`, hooks, `.mcp.json`, `.lsp.json` and `.claude/**` always need your confirmation, even with auto-approve or `bypassPermissions`. See [SECURITY.md](SECURITY.md). |
| **Diagnostics bundle** | `pcode doctor --bundle` or **PerplexiCode: Copy Diagnostics Bundle…** — versions, stage timings and rule decisions, shown in full before export, with no cookies, headers, prompts, code or terminal output. |

<table>
  <tr>
    <td align="center"><img src="docs/images/status-card.png" width="260" alt="Task status card: waiting for approval with the protected-config rule" /><br /><sub>Task state with the rule that stopped it</sub></td>
    <td align="center"><img src="docs/images/diagnostics-preview.png" width="260" alt="Diagnostics bundle preview with redacted fields" /><br /><sub>Diagnostics preview before copying</sub></td>
  </tr>
</table>

</details>

<a id="31-agents-skills--presets"></a>
<a id="screenshots"></a>
<details>
<summary><strong>Interface, agents & skills</strong> · Presets, reusable workflows and screenshot gallery</summary>

### Agents, Skills & Presets

Set up subagents and skills from the UI and start common jobs in one click.

| Where | What you get |
| --- | --- |
| **Welcome screen** | A **Quick start** grid with presets (Review my changes, Fix a bug, Write tests, Build a feature, Explain this project, Security audit). The strip below it shows how many subagents and skills are installed and has **Install starter pack**. |
| **Library button** in the view title (or **PerplexiCode: Agents, Skills & Presets**) | Three tabs. **Task presets**: built-in and your own. **Subagents**: installed ones (open, delete, Start task) and a catalog of 8 (`code-reviewer`, `test-writer`, `debugger`, `security-auditor`, `docs-writer`, `refactorer`, `explorer`, `planner`) that you install into the project or globally. **Skills**: 8 catalog skills (`commit-message`, `code-review-checklist`, `write-tests`, `security-audit`, `debug-playbook`, `api-design`, `release-checklist`, `readme-writer`). Each tab has a form for creating your own items. |
| **Mode menu** | A **Subagents** section: pick `@debugger` and the whole task runs as that subagent, with its prompt and tool list. |
| **Composer** | `/presets`, `/agents`, `/skills` and `/<preset-id>` in the slash menu. The selected preset or agent appears as a chip. |
| **Command palette** | **PerplexiCode: Run Task Preset…**. |

A preset sets the mode, subagent and prompt template (`{{input}}` is replaced with what you type). If the preset needs a subagent or skill that isn't installed, PerplexiCode offers to install it into the project or globally, or to run without it.

Files are standard: subagents go to `.perplexicode/agents/<name>.md` (`~/.perplexicode/agents` for global), skills go to `.perplexicode/skills/<name>/SKILL.md`. Your own presets are stored in `.perplexicode/presets.json`, `~/.perplexicode/presets.json` or the `perplexicodeKilo.taskPresets` setting. Later sources override earlier ones in this order: built-in → global file → setting → project file.

The same actions in the terminal:

```bash
pcode agents catalog                 # list catalog subagents
pcode agents add code-reviewer debugger    # into .perplexicode/agents (-g for global)
pcode skills add commit-message -g
pcode presets                        # list task presets
pcode --preset fix-bug -p "login returns 500"
pcode --agent security-auditor -p "audit src/auth"
```

### Screenshots

<img src="docs/images/hero.png" alt="PerplexiCode welcome screen with task presets, preset library, subagents and a task run by a subagent" width="100%" />

<table>
  <tr>
    <td align="center"><img src="docs/images/welcome.png" width="260" alt="Welcome" /><br /><sub>Welcome screen with Quick start presets</sub></td>
    <td align="center"><img src="docs/images/presets.png" width="260" alt="Task presets" /><br /><sub>Task presets: mode + subagent + prompt</sub></td>
    <td align="center"><img src="docs/images/subagents.png" width="260" alt="Subagents" /><br /><sub>Installed subagents and the catalog</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/images/skills.png" width="260" alt="Skills" /><br /><sub>Skills (<code>SKILL.md</code>, Claude Code compatible)</sub></td>
    <td align="center"><img src="docs/images/create-agent.png" width="260" alt="Create subagent" /><br /><sub>Create your own subagent</sub></td>
    <td align="center"><img src="docs/images/task-with-agent.png" width="260" alt="Task run by a subagent" /><br /><sub>Task run by <code>@debugger</code></sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/images/modes.png" width="260" alt="Mode menu" /><br /><sub>Modes and subagents (<code>Cmd+.</code> cycles modes)</sub></td>
    <td align="center"><img src="docs/images/preset-run.png" width="260" alt="Preset selected" /><br /><sub>Preset chip in the composer</sub></td>
    <td align="center"><img src="docs/images/model-picker.png" width="260" alt="Model picker" /><br /><sub>Model picker with Max badges and Thinking toggle</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/images/agent-task.png" width="260" alt="Agent task" /><br /><sub>Agent task with todo list, tools and checkpoints</sub></td>
    <td align="center"><img src="docs/images/diff-approval.png" width="260" alt="Diff approval" /><br /><sub>Edit approval with inline diff</sub></td>
    <td align="center"><img src="docs/images/followup.png" width="260" alt="Follow-up question" /><br /><sub>Commands and follow-up questions</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/images/mentions.png" width="260" alt="Mentions" /><br /><sub><code>@</code> mentions</sub></td>
    <td align="center"><img src="docs/images/settings.png" width="260" alt="Settings" /><br /><sub>Accounts, models, auto-approve, terminal, context, prompts</sub></td>
    <td align="center"><img src="docs/images/history.png" width="260" alt="History" /><br /><sub>Task history</sub></td>
  </tr>
</table>

<sub>Screenshots are rendered from the test fixture (`npm run test:webview`) with sample data.</sub>

</details>

<img src="docs/visuals/mcp-landscape.png" alt="MCP catalog landscape: 21 entries grouped into Development, Web, Productivity, Security and Pentest, distinguishing configuration templates from setup guides" width="100%" />

<a id="34-mcp-catalog-security-and-parrot-os"></a>
<details>
<summary><strong>MCP catalog · 3.4</strong> · Enabled servers may run on the next task; Parrot OS is not runtime-tested</summary>

### MCP catalog, security and Parrot OS

The MCP tab now includes a curated catalog with searchable Development, Web, Productivity, Security and Pentest categories. Each entry links to upstream documentation and explains its runtime requirements, use case, setup caveats and source-check date. This is a selection of useful integrations, not a measured popularity ranking or a security audit.

- **Configuration templates:** Project / Global buttons collect parameters in native IDE prompts. Tokens are entered in password inputs and stored in VS Code SecretStorage; JSON files contain only `${ENV_VAR}` references. The binding includes the exact config and file, so another server or an edited command/URL cannot silently reuse the saved token. CLI runs supply their own environment variables, not IDE credentials.
- **Setup guides:** Native tools, plugins and integrations requiring additional setup are explicitly labelled Setup guide. They are not presented as one-click installations.
- **Security / Pentest:** Dedicated entries describe code and dependency checks, threat intelligence, web testing, network inventory and reverse engineering. Read the [Security MCP and Parrot OS guide](docs/MCP-SECURITY-PARROT.md) for prerequisites, exact upstream examples and where each tool is useful.
- **No execution during installation:** Installing a catalog template saves an enabled config only. It does not download software, start a process, scan a target or add permission rules. Your next task can connect enabled servers and download/run the declared npm/uv package, subject to the existing workspace trust guard for project stdio servers. Existing server names are not overwritten.

```bash
pcode mcp catalog                   # all entries, requirements and documentation
pcode mcp catalog security
pcode mcp catalog pentest
pcode mcp install context7 -s user  # adds configuration only
pcode mcp install filesystem --set DIRECTORY=/absolute/path/to/allowed/files
```

Catalog tokens must come from the environment, never `--set`, `--env` or `--header` on `mcp install`. Use the manual `pcode mcp add` command after completing a native tool's setup guide. Security tools should run as an ordinary user in a lab or on explicitly authorised targets; Parrot OS compatibility is documented as prerequisites and upstream Linux support, not a claim of VM testing.

[`.env.example`](.env.example) lists the supported token variable names. PerplexiCode does not automatically load dotenv files: export the needed variables in your CLI environment, or use the IDE's native password prompts. Populated `.env` files are excluded from Git and VSIX packaging.

</details>

<a id="33-mcp-servers-and-compute-modes"></a>
<a id="mcp-servers"></a>
<a id="compute-modes"></a>
<a id="new-tools-in-33"></a>
<details>
<summary><strong>MCP & compute · 3.3</strong> · Configuration, trust, permissions and execution modes</summary>

### MCP servers

PerplexiCode speaks the [Model Context Protocol](https://modelcontextprotocol.io) the way Claude Code does, so an existing `.mcp.json` or `~/.claude.json` works without changes.

| | |
| --- | --- |
| **Config files** | `~/.claude.json` (root and `projects[<folder>]`), `~/.claude/.mcp.json`, `~/.perplexicode/mcp.json`, the `mcpServers` block of any settings file, `<project>/.mcp.json`, `.claude/.mcp.json`, `.perplexicode/mcp.json`, `.mcp.local.json` and `*.local.json`. Later files override earlier ones by server name. `${VAR}` and `${VAR:-default}` are expanded in `command`, `args`, `env`, `url` and `headers`. |
| **Transports** | `stdio` (`command` + `args`), `http` (Streamable HTTP) and `sse`, with custom `headers`. Server-initiated `ping` and `roots/list` are answered and `tools/list_changed` refreshes the tool list. |
| **Trust** | stdio servers from the project or `.local.json` start only in a trusted workspace (Workspace Trust in VS Code, `--trust-project` in the CLI). User-level and HTTP servers always start. Untrusted servers are listed with the reason. |
| **Agent tools** | `use_mcp_tool`, `access_mcp_resource`, `list_mcp_resources`, or a direct `<mcp__server__tool>{"arg": 1}</mcp__server__tool>` call. Connected server prompts appear in the IDE `/` popup and CLI REPL as `/<server>:<skill> [key="val"]`. |
| **OAuth 2.0 + PKCE** | `pcode mcp login <server>` and `pcode mcp logout <server>` (or **OAuth Login** / **OAuth Logout** in **Library → MCP**) run loopback OAuth 2.0 + PKCE S256 with RFC 8414 / 9728 metadata discovery, storing tokens in VS Code `SecretStorage` (IDE) or the OS keychain (CLI) and refreshing automatically on HTTP `401`. |
| **Permissions** | Rules `mcp__server__tool`, `mcp__server__tool(key:glob)` / `mcp__server__tool({"nested":{"field":"glob"}})`, `mcp__server__read_resource(uri:glob)`, `mcp__server__*`, `mcp__server`, `mcp` and `mcp(server)` in `allow` / `ask` / `deny`. `deny` rules always win — even when `autoApprove.mcp` or `bypassPermissions` is enabled — and fail closed on malformed JSON arguments. |
| **VS Code** | **Library → MCP** tab (status, tools, resources, prompts, OAuth Login/Logout, add / remove / reconnect, open the config file), `/mcp` and `/server:skill` in the composer, **PerplexiCode: MCP: Reconnect Servers**, **MCP: OAuth Login to Server…**, **MCP: OAuth Logout from Server…**, settings `perplexicodeKilo.mcp.enabled` and `perplexicodeKilo.mcp.extraConfigs`. |
| **CLI** | `pcode mcp list \| add \| remove \| get \| test \| login \| logout`, `--mcp-config <file\|json>` (repeatable), `--strict-mcp-config`, `--no-mcp`, REPL `/mcp [reconnect [name]]` and `/<server>:<skill>`. `pcode doctor` shows the servers. |

```bash
# Supply GITHUB_PERSONAL_ACCESS_TOKEN through your environment before connecting.
pcode mcp install github -s user    # official remote service; saves enabled config only
pcode mcp add docs -t http -H 'Authorization: Bearer ${DOCS_TOKEN}' -- https://mcp.example.com/mcp
pcode mcp list                       # name, type, scope, enabled/untrusted, target, config file
pcode mcp get github                 # connects and lists tools and resources
pcode -p "list open issues labelled bug" --allowedTools "mcp__github__list_issues"
pcode -p "summarise README" --mcp-config ./ci-mcp.json --strict-mcp-config
```

```jsonc
// .mcp.json (project) — the Claude Code format
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] },
    "docs": { "type": "http", "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
  }
}
```

### Compute modes

A compute mode decides how Perplexity runs the request; the model picker still decides which model answers in Search mode.

| Mode | What runs | Plan |
| --- | --- | :---: |
| `search` (default) | Standard query with the selected model, optional Thinking and web search | Free |
| `light` · `standard` · `high` · `ultra` | Perplexity Computer harness with Claude Sonnet 5.5 · Claude Opus 5.5 · GPT-6.2 Astra · Claude Fable 5.2 (Ultra uses high effort) | **Max** |
| `computer` | Computer (ASI) with the ASI variant of the selected model | **Max** |
| `research` | Deep Research | Pro |
| `agentic_research` | Agentic research synthesis | **Max** |
| `labs` | Labs / Studio for files, apps and structured artifacts | Pro |

If a mode is not available for your accounts or its quota is exhausted, the request falls back along a chain (Computer harness → Comet browser agent → Search with the closest chat model; Deep Research → Best) and the task log says which mode was actually used.

- **VS Code**: the compute pill next to the model picker, **PerplexiCode: Select Compute Mode**, setting `perplexicodeKilo.computeMode` (default `search`); the status bar shows the active mode.
- **CLI**: `pcode --compute ultra -p "…"`, REPL `/compute [mode]`, `pcode models` lists the modes, and `computeMode` in `.perplexicode/settings.json` sets a per-project default.

### Additional tools

`glob_files` (gitignore-style patterns inside the workspace), `search_and_replace` (literal or regex, optional line range) and `web_fetch` (HTTP(S) GET with redirects, size limit and HTML → text; rules `WebFetch(domain:docs.example.com)` and the **Web** auto-approve toggle).

</details>

<img src="docs/visuals/workflow.png" alt="Controlled agent workflow: task and context enter the shared core, permission checks govern tools and edits, tool results continue the loop, and configured verification gates completion" width="100%" />

<a id="30-headless-core--pcode-cli"></a>
<details>
<summary><strong>Headless core & pcode CLI</strong> · Permissions, hooks, verification and resumable sessions</summary>

The extension and a terminal CLI share one agent core, so you get Kilo Code in the editor and Claude Code in the terminal from one install.

| | |
| --- | --- |
| **`pcode` CLI** | REPL with diff approvals and slash commands (`/mode`, `/permissions`, `/compact`, `/resume` …). Headless `pcode -p "…"` with `--output-format text\|json\|stream-json` for scripts and CI. |
| **Claude Code compatible config** | Reads `.claude/settings.json` (permissions and hooks), `.claude/agents/*.md`, skills and `CLAUDE.md`. Your existing `.claude/` folder works as is, next to `.perplexicode/`. |
| **Permissions** | `allow` / `ask` / `deny` rules such as `Bash(npm test:*)` and `Edit(src/**)`. Modes `default`, `acceptEdits`, `plan` and `bypassPermissions`. Built-in protection for `.env`, keys and `.ssh`, including through symlinks and `cat .env`. |
| **Hooks** | `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SubagentStop`, `SessionStart`, `SessionEnd`. Exit code 2 blocks the action. JSON decisions are supported. Project hooks run only in trusted folders. |
| **Verify before done** | `verify.command` (for example `npm test`) runs before the task can finish, and a failing check sends the agent back to fix it. Each task ends with a status: verified, needs review, failed, blocked or no changes. |
| **Subagents** | `new_task` can delegate to your own agents. Each one has its own prompt, model and tool list, and the tool list is enforced. |
| **Resume anywhere** | Every IDE or CLI task writes a journal to `~/.perplexicode/sessions`. `pcode -c` continues the last one. Commands that were cut off by a crash are flagged, and the agent checks the real state before re-running them. |
| **Fewer round-trips** | Up to 5 read-only tool calls from one answer run in one step. |
| **Worktrees** (3.7) | `pcode -w [name]` runs the task in an isolated git worktree; `pcode worktree list \| apply <name> \| discard <name>` brings the result back or drops it. |
| **Daemon** (4.0) | `pcode serve` exposes the core over a Unix socket or WebSocket for the IDE — see [Remote core](#40-remote-core-lsp-repl--quick-edit). |
| **REPL extras** (3.6 – 4.0) | `!<command>`, `/rewind [list\|n]`, `/context`, `/worktree`, `/<server>:<prompt>` and a live timer for long commands. |
| **Two transports** | Your Perplexity Pro/Max web session, with account rotation (shared with the extension through **PerplexiCode: Share Accounts with CLI** or `pcode login`), or any OpenAI-compatible endpoint (`--provider openai`: Ollama, LM Studio, vLLM). |

```bash
git clone https://github.com/MRX7999/PerplexiCode-Kilo && cd PerplexiCode-Kilo
npm ci && npm run build && npm link          # puts `pcode` on PATH
pcode login                                  # paste the Cookie header (hidden input) or use --browser
pcode doctor
pcode -p "fix the failing test" --permission-mode acceptEdits --allowedTools "Bash(npm test:*)"
pcode -w -p "migrate to the new API" --cross-review    # isolated worktree + cross-model review
pcode worktree apply <name>                             # copy the result into your checkout
pcode models update                                     # refresh the model list (SHA-256 verified)
pcode doctor --bundle -o diag.json                      # redacted diagnostics for an issue
```

Exit codes of `pcode -p`, stable for CI:

| Code | Meaning |
| :---: | --- |
| `0` | Done |
| `1` | Runtime error |
| `2` | `verify.command` failed |
| `3` | Blocked by a rule, a hook or `--stop-on-fallback` |
| `4` | `--max-turns` reached |
| `5` | Not signed in |
| `6` | Worktree apply conflict |
| `64` | Invalid arguments (including a secret passed as an argument) |
| `130` | Interrupted (`Ctrl+C`) |

Other flags added in 3.5 – 4.2: `--full-auto`, `--auto-skills`, `--stop-on-fallback`, `--repo-map` / `--no-repo-map`, `--repo-map-chars <n>`, `--max-rpm <n>`, `--max-parallel-subtasks <n>`, `--cross-review`, `--cross-review-model <id>`. Full list: `pcode --help`.

See [docs/CORE-3.0.md](docs/CORE-3.0.md) for the full reference and [examples/claude-code-compat](examples/claude-code-compat) for a working configuration.

</details>

<a id="models"></a>
<details>
<summary><strong>Models</strong> · Account discovery, fallback catalog and subscription handling</summary>

The model list matches the current Perplexity picker. It is loaded live from your account's model config, with a bundled snapshot (2026-11-27, 133 models) as a fallback.

| Model | Provider | Plan | Thinking |
| --- | --- | :---: | :---: |
| Best | Perplexity | Free | — |
| GPT-6.2 Sol `NEW` | OpenAI | Pro | ✓ |
| GPT-6.2 Astra `NEW` | OpenAI | **Max** | ✓ |
| Gemini 4 Carbon | Google | **Max** | ✓ |
| Gemini 4 Neon `NEW` | Google | Pro | ✓ |
| Claude Sonnet 5.5 | Anthropic | Pro | ✓ |
| Claude Opus 5.5 | Anthropic | **Max** | ✓ |
| Claude Fable 5.2 | Anthropic | **Max** | ✓ |
| Kimi K3 | Moonshot AI | Pro | built-in |
| GLM 5.3 | Z.ai | Pro | built-in |
| Grok 4.7 | xAI | Pro | ✓ |
| Nemotron 3.5 Super VL | NVIDIA | Pro | — |
| **More models** (121) | Anthropic, OpenAI, Google, xAI, Perplexity Sonar… | Pro / Max | per model |

<table>
  <tr>
    <td align="center"><img src="docs/images/model-picker.png" width="300" alt="Model picker with the 2026-11-27 featured models" /><br /><sub>Featured models</sub></td>
    <td align="center"><img src="docs/images/more-models.png" width="300" alt="More models list" /><br /><sub>More models</sub></td>
  </tr>
</table>

When Perplexity adds models between releases, run `pcode models update` or **PerplexiCode: Update Model Catalog from Repository**: the new list is applied only if its SHA-256 matches, otherwise the bundled snapshot stays in use.

Max models unlock automatically for Max accounts. If a Max model is picked on a Pro-only account pool, the request falls back to **Best**. Override plan detection with `perplexicodeKilo.subscriptionPlan` if needed, and use **PerplexiCode: Refresh Models and Quotas** after Perplexity adds new models.

</details>

<a id="commands-and-shortcuts"></a>
<details>
<summary><strong>Commands & shortcuts</strong> · Editor actions and keyboard reference</summary>

| Command | macOS | Windows / Linux |
| --- | --- | --- |
| PerplexiCode: Open Agent | `Cmd+Alt+K` | `Ctrl+Alt+K` |
| PerplexiCode: New Task | `Cmd+Alt+N` | `Ctrl+Alt+N` |
| PerplexiCode: Switch to Next Mode | `Cmd+.` | `Ctrl+.` |
| PerplexiCode: Quick Edit Selection | `Cmd+I` | `Ctrl+I` |
| PerplexiCode: Add Selection to Chat | `Cmd+Shift+I` | `Ctrl+Shift+I` |
| PerplexiCode: Add to Context | `Cmd+K Cmd+A` | `Ctrl+K Ctrl+A` |
| PerplexiCode: Explain / Fix / Improve Code | context menu, lightbulb | context menu, lightbulb |
| PerplexiCode: Explain Current File | Command Palette | Command Palette |
| PerplexiCode: Add Terminal Selection to Context | terminal context menu | terminal context menu |
| PerplexiCode: Generate Commit Message | Source Control title bar | Source Control title bar |
| PerplexiCode: Select Model / Mode / Compute Mode | status bar | status bar |
| PerplexiCode: Inspect Task Context… | task header / `/context` / Command Palette | task header / `/context` / Command Palette |
| PerplexiCode: Copy Diagnostics Bundle… | task header / Command Palette | task header / Command Palette |
| PerplexiCode: MCP: Reconnect Servers · OAuth Login to Server… · OAuth Logout from Server… | Command Palette, Library → MCP | Command Palette, Library → MCP |
| PerplexiCode: Remote Core: Connect to pcode serve… · Disconnect | Command Palette | Command Palette |
| PerplexiCode: Update Model Catalog from Repository | Command Palette | Command Palette |
| PerplexiCode: Install Skill from Source… | Command Palette, Library → Skills | Command Palette, Library → Skills |
| PerplexiCode: Toggle Full Auto | Command Palette, **Full Auto** button above the composer | Command Palette, **Full Auto** button above the composer |
| PerplexiCode: Configure Multi-Model Action Routing | Command Palette, model picker footer, Settings → Models | Command Palette, model picker footer, Settings → Models |
| PerplexiCode: Compact Current Task · Set Permission Mode | Command Palette | Command Palette |
| PerplexiCode: Share Accounts with CLI (pcode) | Command Palette | Command Palette |
| PerplexiCode: Task History · Settings · Open in Editor Tab | view title bar | view title bar |
| PerplexiCode: Add / Manage Accounts · Set Account Rotation Strategy · Refresh Models and Quotas | Command Palette | Command Palette |

</details>

<a id="settings"></a>
<details>
<summary><strong>Settings</strong> · All defaults, approval controls and context limits</summary>

| Setting | Default | Description |
| --- | --- | --- |
| `perplexicodeKilo.defaultModel` | `turbo` (Best) | Model for new tasks. |
| `perplexicodeKilo.subscriptionPlan` | `auto` | Force `pro` or `max` when detection is wrong. |
| `perplexicodeKilo.computeMode` | `search` | Default compute mode: `search`, `light`, `standard`, `high`, `ultra`, `research`, `agentic_research`, `labs`. |
| `perplexicodeKilo.mcp.enabled` | `true` | Connect to configured MCP servers. |
| `perplexicodeKilo.mcp.extraConfigs` | `[]` | Extra MCP config files or inline JSON, like `pcode --mcp-config`. |
| `perplexicodeKilo.agent.autoApprove.enabled` | `true` | Master switch for auto-approval. |
| `perplexicodeKilo.agent.autoApprove.read` | `true` | Reading, listing and searching inside the workspace. |
| `perplexicodeKilo.agent.autoApprove.readOutsideWorkspace` | `false` | Reads outside the workspace. |
| `perplexicodeKilo.agent.autoApprove.write` | `false` | Creating and editing files. |
| `perplexicodeKilo.agent.autoApprove.execute` | `false` | Commands matching `allowedCommands`. |
| `perplexicodeKilo.agent.autoApprove.modeSwitch` | `true` | Mode switches requested by the agent. |
| `perplexicodeKilo.agent.autoApprove.subtasks` | `true` | Orchestrator subtasks. |
| `perplexicodeKilo.agent.autoApprove.todo` | `true` | Todo list updates. |
| `perplexicodeKilo.agent.autoApprove.retry` | `true` | Retry failed Perplexity requests. |
| `perplexicodeKilo.agent.autoApprove.mcp` | `false` | MCP tool calls and resource reads (permission rules still apply). |
| `perplexicodeKilo.agent.autoApprove.web` | `false` | `web_fetch` requests (`WebFetch(domain:…)` rules still apply). |
| `perplexicodeKilo.agent.allowedCommands` | `npm test`, `npm run`, `git status`, `git diff`, `git log`, `ls`, `cat`, `pwd` | Command prefixes that may run without approval (`*` = all). |
| `perplexicodeKilo.agent.deniedCommands` | `rm -rf`, `sudo`, `git push --force` | Prefixes that always need approval. |
| `perplexicodeKilo.agent.maxRequestsPerTask` | `40` | Ask before continuing after this many requests. |
| `perplexicodeKilo.agent.maxReadFileLines` | `500` | Lines per `read_file` call (a page also ends at `toolResultMaxChars`, inside a thread at `threadToolResultMaxChars`). |
| `perplexicodeKilo.agent.commandTimeoutSeconds` | `120` | Command timeout, `0` = none. |
| `perplexicodeKilo.agent.terminalOutputLineLimit` | `300` | Terminal lines sent to the model. |
| `perplexicodeKilo.agent.webSearch` | `auto` | Whether Perplexity may search the web for agent requests. |
| `perplexicodeKilo.agent.contextStrategy` | `auto` | Thread follow-ups or full self-contained prompts. |
| `perplexicodeKilo.agent.maxPromptChars` | `38500` | Prompt size limit; older turns are condensed. Capped at `messageCharLimit − 1500`. |
| `perplexicodeKilo.agent.messageCharLimit` | `40000` | Hard limit of one Perplexity chat message; every request, follow-ups included, stays below it. |
| `perplexicodeKilo.agent.toolResultMaxChars` | `8000` | One tool result / `read_file` page in a self-contained prompt (≤ 20 % of it); larger outputs go to `.perplexicode/context/`. |
| `perplexicodeKilo.agent.threadToolResultMaxChars` | `16000` | The same inside a live thread, where a message carries nothing else. |
| `perplexicodeKilo.agent.contextLayers` | `auto` | Agent instructions, project rules and project map in setup messages apart from the task: `auto` (when one message is too small), `always` or `off`. |
| `perplexicodeKilo.agent.rulesInlineMaxChars` | `6000` | Budget for rules inside a self-contained prompt (≤ 15 % of it); longer rules go into the setup in full or, without a setup, as beginning + outline. |
| `perplexicodeKilo.agent.permissionMode` | `default` | `default`, `acceptEdits`, `plan` or `bypassPermissions` — same rules as `pcode --permission-mode`. |
| `perplexicodeKilo.agent.hooks.enabled` | `true` | Run hooks from `.claude/settings.json` / `.perplexicode/settings.json` (project hooks need a trusted workspace). |
| `perplexicodeKilo.agent.journal.enabled` | `true` | Write the session journal to `~/.perplexicode/sessions` so tasks can be resumed from the CLI. |
| `perplexicodeKilo.agent.readBatchSize` | `0` | Read-only tool calls run in one step; `0` uses the settings-file value (5). |
| `perplexicodeKilo.agent.worktreeEnabled` | `false` | Run tasks inside an isolated git worktree from `HEAD` with strict symlink and `git -C` confinement. |
| `perplexicodeKilo.agent.maxParallelSubtasks` | `3` | Maximum concurrent subagents in Orchestrator mode (readers in main tree, writers in isolated worktrees). |
| `perplexicodeKilo.agent.repoMapEnabled` | `true` | Include the structural `@repo` map (symbols, signatures, imports, related tests) within budget. |
| `perplexicodeKilo.agent.repoMapMaxChars` | `6000` | Hard character ceiling for `@repo`. |
| `perplexicodeKilo.agent.autoCompactThreshold` | `0.8` | Fraction of `maxPromptChars` triggering structured auto-compaction (`0` disables). Applies to self-contained prompts; a live thread is compacted only at `threadContextChars`. |
| `perplexicodeKilo.agent.threadMaxMessages` | `100` | Messages one Perplexity thread takes for a task; then the task continues in a new thread from a summary. |
| `perplexicodeKilo.agent.threadContextChars` | `200000` | Characters (sent + received) one Perplexity thread carries for a task; whichever of the two limits comes first starts a new thread. |
| `perplexicodeKilo.agent.autoCompactKeepSteps` | `4` | Latest dialogue steps kept untouched during auto-compaction. |
| `perplexicodeKilo.agent.stopOnFallback` | `false` | Stop the task instead of falling back to another compute mode, model or account. |
| `perplexicodeKilo.agent.crossModelReview` | `false` | Run an independent review of the git diff and `verify` status using a model from a different family before `attempt_completion`. |
| `perplexicodeKilo.agent.crossModelReviewModel` | `""` | Optional preferred reviewer model ID for cross-model review (empty auto-selects another model family). |
| `perplexicodeKilo.agent.modelRouting.enabled` | `false` | Multi-model action routing (multi-agent): route each action role to its configured model, thinking mode, and compute tier. |
| `perplexicodeKilo.agent.modelRouting.roles` | `{}` | Per-action model overrides keyed by `architect`, `code`, `debug`, `review`, `ask`, `orchestrator`, `subtask`, `quickEdit`, `compact`. |
| `perplexicodeKilo.agent.autoSkills` | `true` | Auto Skill: offer `find_skill` / `install_skill` to the agent. Every install asks. |
| `perplexicodeKilo.agent.fullAuto` | `false` | Full Auto: never wait for approval or answers; guardrails are refused instead of asked; clean skills found by `find_skill` are installed (max 3 per task). User settings only. |
| `perplexicodeKilo.agent.windowsCompat` | `true` | Experimental Windows compatibility layer: real shell detection, UTF-8 output, hooks through Git Bash, named pipe for `pcode serve --socket`. No effect on macOS and Linux. Also `pcode --no-windows-compat`, `PCODE_WINDOWS_COMPAT=0`. |
| `perplexicodeKilo.agent.skillRegistries` | `["clawhub", "skills-sh"]` | Registries used by `find_skill` and Library → Skills → Search online. |
| `perplexicodeKilo.rotation.maxRequestsPerMinute` | `12` | Conservative per-account RPM cap before rotating or throttling. |
| `perplexicodeKilo.agent.language` | `auto` | Reply language, e.g. `en`, `ru`. |
| `perplexicodeKilo.agent.customInstructions` | — | Instructions added to every mode. |
| `perplexicodeKilo.agent.modeInstructions` | `{}` | Per-mode instructions keyed by mode slug. |
| `perplexicodeKilo.agent.diffEnabled` | `true` | Use `apply_diff` instead of full rewrites. |
| `perplexicodeKilo.agent.includeFileListOnStart` | `true` | Send the workspace file list with the first request. |
| `perplexicodeKilo.agent.revealEditedFiles` | `true` | Open files after the agent edits them. |
| `perplexicodeKilo.taskPresets` | `[]` | Your own task presets. |
| `perplexicodeKilo.excludePatterns` | `node_modules`, `.git`, `dist`, `out`, `.next` | Globs excluded from context. |
| `perplexicodeKilo.remote.url` | `""` | Remote `pcode serve` endpoint (`unix:///path/to/serve.sock` or `ws://127.0.0.1:4190`); bearer token is kept in OS `SecretStorage` and Perplexity cookies never leave the IDE machine. |
| `perplexicodeKilo.models.remoteCatalogUrl` | `""` | Custom repository URL for SHA-256 verified `bundledModelsConfig.json` updates (empty uses the official `MRX7999/PerplexiCode-Kilo` URL; built-in snapshot stays fallback). |
| `perplexicodeKilo.models.remoteCatalogSha256Url` | `""` | Custom URL for `bundledModelsConfig.json.sha256` digest verification. |

</details>

<a id="migrating-to-40"></a>
<a id="миграция-на-40"></a>
<details>
<summary><strong>Migrating to 4.0</strong> · Eleven behaviour changes since 3.4 · no settings renamed</summary>

## Migrating to 4.0

Every `perplexicodeKilo.*` setting keeps its name, saved accounts stay in SecretStorage, and Claude Code configs (`.claude/settings.json`, hooks, agents, skills, `.mcp.json`) keep working unchanged. These are all the incompatible or behaviour changes between `3.4.0` and `4.0.0`:

| # | Change | What to do |
| :---: | --- | --- |
| 1 | **No secrets in CLI arguments.** `pcode login`, `pcode mcp install` and `pcode serve` refuse `--token` and other secrets passed as arguments with exit code `64`. | Use environment variables (`PPLX_COOKIE`, `PCODE_SERVE_TOKEN`), `--token-env`, `--token-stdin`, the hidden prompt or `~/.perplexicode/serve.token` (`0600`). |
| 2 | **Shell commands are checked per segment.** Chains (`;`, `&&`, `\|\|`, `\|`, `&`, new lines), `env VAR=…` wrappers and `sh -c` / `bash -c` / `zsh -c` scripts are split, and every segment must pass `allow` / `deny` on its own. `$(…)`, backticks, `eval` and redirections (`>`, `>>`, `<`) always ask. | Allow rules that relied on the first command's prefix may now prompt — add rules for the other segments. |
| 3 | **Agent config edits always ask.** Writing or deleting `.perplexicode/settings*.json`, hook scripts, `.mcp.json`, `.lsp.json` and anything under `.claude/**` needs your confirmation, even with `autoApprove.write`, `acceptEdits` or `bypassPermissions`. | Nothing to change; expect a prompt for these files. |
| 4 | **`web_fetch` blocks local and private addresses.** Loopback (`127.0.0.0/8`, `::1`), RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), link-local and cloud metadata (`169.254/16`, `fe80::/10`), CGNAT, ULA and `.localhost` / `.internal` are refused, including after redirects. | Reach local services through an explicit MCP server. |
| 5 | **Safe resume after a crash.** A command cut off before its exit code was recorded (`command_unconfirmed`) cannot be re-run blindly after `pcode --continue` / `--resume` or reopening the task. | The agent first inspects the workspace with `read_file`, `list_files` or `search_files`. |
| 6 | **MCP argument rules beat auto-approve.** `permissions.deny` / `ask` with argument predicates (for example `mcp__db__query(sql:*DROP*)`) win over `autoApprove.mcp: true`; malformed JSON arguments are blocked when such a `deny` rule exists. | Review `deny` rules that used to be bypassed by auto-approve. |
| 7 | **Worktrees never merge on their own.** `--worktree` / `worktreeEnabled` tasks and writing Orchestrator subagents run in separate git worktrees with no automatic `merge`, `commit` or `push`. | Bring results back with **Apply** or `pcode worktree apply <name>`; a conflict leaves your tree untouched and the CLI exits with `6`. |
| 8 | **Fixed exit codes for `pcode -p`.** `0` done, `1` runtime error, `2` `verify.command` failed, `3` blocked by a rule / hook / `stopOnFallback`, `4` `--max-turns` reached, `5` not signed in, `6` worktree conflict, `64` invalid arguments, `130` interrupted. | CI scripts that compared against `1` only should check for non-zero or the specific code. |
| 9 | **12 requests per minute per account, optional hard stop on fallback.** `perplexicodeKilo.rotation.maxRequestsPerMinute` defaults to `12`. With `perplexicodeKilo.agent.stopOnFallback: true` (`--stop-on-fallback`) the task stops with *needs you* instead of switching mode or model. `council` mode is not offered because it is not in `bundledModelsConfig.json`. | Raise the RPM cap if you run many accounts; turn on `stopOnFallback` if a silent model switch is unacceptable. |
| 10 | **`pcode serve` security boundary.** The daemon never stores or accepts cookies, `csrfToken` or `sessionToken`; model calls go back to the IDE through `llm/complete`, and any message with session fields is rejected (`RemoteSecurityViolationError`). Project `.lsp.json` servers start only in trusted folders. | Use `--trust-project` for project LSP and hooks on the daemon. |
| 11 | **`Cmd/Ctrl+I` opens Quick Edit.** With a selection in an editable file, `Cmd+I` (macOS) / `Ctrl+I` (Windows, Linux) runs `perplexicodeKilo.quickEditSelection`. | **Add Selection to Chat** (`perplexicodeKilo.askAboutSelection`) is on `Cmd/Ctrl+Shift+I`; rebind in Keyboard Shortcuts if you prefer the old key. |

</details>

<a id="build-from-source"></a>
<a id="project-layout"></a>
<details>
<summary><strong>Build & project layout</strong> · Local checks, packaging and release workflow</summary>

Requirements: [Node.js](https://nodejs.org/) 20+ and npm.

```bash
git clone https://github.com/MRX7999/PerplexiCode-Kilo.git
cd PerplexiCode-Kilo
npm ci
npm run lint                                   # extension + webview type check
npm test                                       # parser, diff engine, tools, models, agent loop, transport
npx vsce package --out perplexicode-kilo.vsix  # build the VSIX
```

`npm run test:webview` renders the webview in headless Chromium and saves screenshots to `out/test/` (needs a [Playwright](https://playwright.dev/) Chromium in `~/.cache/ms-playwright`).

Releases are built by [GitHub Actions](.github/workflows/release.yml): pushing a `vX.Y.Z` tag that matches `package.json` runs lint and tests, packages the VSIX, attaches it with `SHA256SUMS.txt` to a GitHub release and publishes it to Open VSX and the VS Code Marketplace. [`canary.yml`](.github/workflows/canary.yml) checks the Perplexity protocol every night.

### Project layout

```text
src/
  extension.ts          activation, commands, code actions, webview providers
  agent/                agent loop, modes, prompts, tool parser and executor, diff engine, transport, task store
  api/                  Perplexity client, model catalog, bundled model config (+ .sha256), quotas, account rotation
  core/                 headless agent core shared by the IDE, the CLI and pcode serve (permissions, hooks, LSP, worktrees, repo map)
  cli/                  pcode CLI, REPL and serve daemon
  config/ · migration/  settings loading and 1.x / 2.x migration
  providers/            login flows
  storage/              account manager (SecretStorage)
  ui/                   status bar
webview-ui/agent/       chat UI (TypeScript + CSS, bundled with esbuild)
test/                   unit and agent tests, webview render harness
scripts/                install.sh, install.ps1 (SHA-256 verified)
docs/                   CORE-3.0.md, screenshots and diagrams
.github/workflows/      CI, release and nightly canary
```

</details>

<a id="troubleshooting"></a>
<details>
<summary><strong>Troubleshooting</strong> · Authentication, installation and task recovery</summary>

| Problem | Fix |
| --- | --- |
| Max models are locked on a Max account | Run **Refresh Models and Quotas**, or set `perplexicodeKilo.subscriptionPlan` to `max`. |
| `401` / session expired | **Manage Accounts** → refresh session, or add the account again. |
| The CLI says `NOT registered` | Harmless Antigravity warning; check `--list-extensions --show-versions`. |
| Install script cannot find the editor | Pass `--vsix` with a downloaded file, or use **Install from VSIX…**. |
| Agent stops after many steps | Raise `perplexicodeKilo.agent.maxRequestsPerTask`. |
| A command still asks with **All commands (\*)** ticked | The command runs a program chosen at run time (`"$bin" --version`), or uses `case`, a shell function, `[[ … ]]` or `{ …; }`, so it cannot be checked against the allow and deny lists (rule `shell.unparseable`). Approve it, or turn on [Full Auto](#42-full-auto) for unattended tasks. |
| Full Auto shows *Blocked* / `[DENIED] [Full Auto]` | A guardrail refused the action (the rule is in the message): a denied prefix, `sudo`, a protected config, a `permissions.ask` rule, an edit outside the workspace, or a skill that was not found by `find_skill` or did not scan clean. Do it yourself, or change the rule in your user settings. |
| Task sits at *0 requests* with no folder open | Open a project folder. Since 4.0.2 a task in the home directory skips the start-up file list and the `@repo` map, so it no longer stalls on `~/Library` or iCloud folders. |
| `Connection timed out` / `Connection failed: could not connect to www.perplexity.ai` | Your machine cannot reach `www.perplexity.ai` over TCP. Check with `curl -sv -m 20 -o /dev/null https://www.perplexity.ai/`, then your VPN, proxy or router exclusions. Since 4.0.2 network errors no longer mark the account as failed, so you will not see *No active Perplexity account* afterwards. |
| Task stopped with *needs you* after a fallback | `stopOnFallback` is on and the requested mode or model is not available for your accounts. Pick another one or turn the setting off. |
| `pcode` exits with code `64` | A secret was passed as an argument (for example `--token`). Use `PCODE_SERVE_TOKEN`, `--token-env`, `--token-stdin` or the hidden prompt. |
| `lsp` says *No LSP servers configured* (CLI) | Add the server to `.lsp.json` or `~/.perplexicode/lsp.json`; project files also need `--trust-project`. |
| Catalog update says the hash does not match | Nothing changed — the bundled snapshot is still used. Check `remoteCatalogUrl` / `remoteCatalogSha256Url` point to the same commit. |
| Remote Core cannot connect | Check the endpoint and token (`~/.perplexicode/serve.token`), and that the socket or SSH tunnel exists. The IDE stays in local mode until it connects. |
| `pcode skills install` says `HTTP 403` / `rate limit` from GitHub | GitHub's unauthenticated limit is 60 requests per hour. Export `GITHUB_TOKEN` (a token with no scopes is enough for public repositories) and retry. |
| A skill install says *blocked by the scan* | The skill contains a high-risk pattern (listed in the message). Read the files at the pinned link; install it only if you trust it (`--allow-risky` / **Install anyway**). |
| `pcode skills verify` reports `modified` | A file in an installed skill no longer matches `skills-lock.json`. Reinstall with `pcode skills install <source> --force` or keep your edit. |
| Something else | `pcode doctor --bundle` or **Copy Diagnostics Bundle…** — attach the redacted file to an issue. |
| `Unable to write to User Settings … is not a registered configuration` | The extension was updated while the window stayed open. Run **Developer: Reload Window**. Since 2.1.0 the change is saved anyway and moved into settings after the reload. |
| Anything else | Open **Output → PerplexiCode** and attach the log to an [issue](https://github.com/MRX7999/PerplexiCode-Kilo/issues). |

</details>

<a id="credits"></a>
<a id="disclaimer"></a>
<a id="license"></a>
<details>
<summary><strong>Credits, disclaimer & license</strong> · Unofficial community project, subscription limits and MIT terms</summary>

### Credits

- Original extension: [yuki-20/PerplexiCode](https://github.com/yuki-20/PerplexiCode) (MIT).
- Agent design, modes and tool protocol follow [Kilo Code](https://github.com/Kilo-Org/kilocode), itself based on [Roo Code](https://github.com/RooCodeInc/Roo-Code) and [Cline](https://github.com/cline/cline).

### Disclaimer

PerplexiCode is an unofficial community project and is not affiliated with or endorsed by Perplexity AI, Kilo Code or Google. It uses your own Perplexity web session; usage counts against your subscription limits and is subject to the [Perplexity Terms of Service](https://www.perplexity.ai/hub/legal/terms-of-service).

### License

[MIT](LICENSE). Original work © yuki-20; PerplexiCode Kilo changes © MRX7999.

</details>
