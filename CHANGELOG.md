# Changelog

All notable changes to PerplexiCode Kilo. Versions follow [Semantic Versioning](https://semver.org/).

## [4.6.0] - 2026-12-23

Agent instructions and project files travel apart from the task: they open the thread in messages of their own.

### Fixed
- **Service files took the room for code.** The harness (about 15 000 characters), project rules, project map, task and conversation shared one 40 000-character message. An `AGENTS.md` of 14 000 characters did not fit, so the agent got its beginning, read the rest with extra requests and had little room left for code. A new Search thread now starts with 1 to 3 setup messages (harness, MCP list, instructions, project rules in full, project map; the model answers `READY`), then the task gets a message of its own. Follow-ups carry only the latest message, as since 4.5.2.
- **The task was cut to about 200 characters by compaction.** Auto-compaction and a new thread kept one line of it. The task (up to 16 000 characters) and later user messages (up to 1 500 each) are now carried word for word next to the summary, also through several compactions in a row.
- **Steps vanished without a trace.** Steps that did not fit into a replacement thread were dropped. They are now summarized, and in a self-contained prompt a short tool result no longer shortens the task.
- **Long lines were dropped whole.** A paragraph pasted as one line, or minified code, was left out together with everything after it. It is now cut inside the line.
- **Mode switch repeated the whole system prompt.** The next follow-up carried it next to the latest result. Now it carries what the thread has not seen: role, new tool docs, changed limits, rules of the new mode, and what no longer applies. A switch made while a request was running was lost; it now reaches the model with the next message.
- **`/compact` sent a long transcript as one message.** Up to 100 000 characters went out at once, so the end and the instruction to summarize were past the limit. The transcript now goes out in parts.
- **`/compact` refused a finished task the first time.** While the result waited for feedback, the command answered "The task is running" and worked on the second try. Restoring a checkpoint had the same problem.
- **A message typed while `/compact` was writing the summary was lost.** It went away with the old transcript. It now follows the summary.
- **Files read in one step got small pages of one size.** Each large file had 7 700 characters, also when the message had room left. The follow-up is now shared by need: small files take what they need, the large ones split the rest. Three files of 300 lines read together with two short ones: 270 lines of each instead of 180.
- **A request failed after a successful session refresh.** The retry was taken for a loop.
- **Long text without spaces froze the prompt.** One of the secret patterns was quadratic: 200 000 characters of hex took 8 seconds on every request.
- **Copies of rules pushed out saved tool outputs.** Rules from outside the workspace were written to `.perplexicode/context/` again on every request. The same text now keeps its file.

### Added
- **`perplexicodeKilo.agent.contextLayers`** (`auto`, `always`, `off`; CLI `PCODE_CONTEXT_LAYERS`). `auto` uses the setup only when one message is too small for the service files and the task, so a small project spends no extra request. Every setup message is one more request per new thread. When Perplexity does not take the setup, the same step goes out as one self-contained message.
- **`perplexicodeKilo.agent.threadToolResultMaxChars`** (default 16 000, 2 000 – 100 000; CLI `PCODE_THREAD_TOOL_RESULT_MAX_CHARS`). Size of one tool result and one `read_file` page inside a live thread. Self-contained prompts keep `toolResultMaxChars`.
- **Context Inspector** marks the items that go into the setup and shows how full the task message is. The request line in the chat and the journal event `request_end` carry `setupChars` and `setupMessages`.
- **`npm run bench:layers`.** Measures what each message holds and how many requests a scripted task takes, with the real agent loop and transport and no network.
- Diagram `docs/visuals/context-layers.png`.

### Measured
`AGENTS.md` of 13 859 characters, 96 files, project map on, the agent reads 6 files of 300 lines.

| | 4.5.2 | 4.6.0 |
| --- | --- | --- |
| Message with the task | 24 213 | 3 422, after a setup message of 32 384 |
| Free for code in that message | 15 787 | 36 578 |
| Code in one request | 150 lines | 300 lines |
| Requests | 15, two of them for `AGENTS.md` | 8, one of them the setup |
| Requests when the thread is dropped halfway | 17 | 9, two of them the setup |

### Compatibility
- `contextLayers: off` restores one message for everything. The setup is not used with `contextStrategy: full`, context exclusions, Computer, Deep Research, Labs and OpenAI-compatible providers.
- `pcode serve` 4.6 sends the setup only to an IDE that announces support for it; an older IDE keeps getting one prompt.

## [4.5.2] - 2026-12-21

Hotfix: one task uses one Perplexity thread for up to 100 messages or 200 000 characters.

### Fixed
- **A new Perplexity thread on almost every step.** Since 4.5.1 auto-compaction fired at 80 % of `maxPromptChars` (~31 000 characters) and dropped the thread every few steps. It now runs only for self-contained prompts (no live thread, `contextStrategy: full`, context exclusions); a live thread sends only the new step anyway.
- **Model routing opened a new thread on every role switch.** A follow-up required the same model as the thread. Any model can now continue the thread; the account and the search mode must still match, and a rejected follow-up still falls back to a full resend.
- **Mode switch reset the thread.** The thread is kept; the next follow-up starts with `[Mode switched to …]` and the new mode instructions, which replace the earlier ones. The follow-up stays inside `messageCharLimit`.

### Added
- **`perplexicodeKilo.agent.threadMaxMessages`** (default 100, 2 – 1 000; CLI `PCODE_THREAD_MAX_MESSAGES`) and **`perplexicodeKilo.agent.threadContextChars`** (default 200 000, 40 000 – 2 000 000; CLI `PCODE_THREAD_CONTEXT_CHARS`). The agent counts the messages and the characters a thread carries (sent + received). When the thread has `threadMaxMessages` messages or the next message would cross `threadContextChars`, older turns become a structured summary, the task continues in a new thread and the chat shows a notice. Core event `thread_rotated`.
- **`npm run bench:threads`.** Counts Perplexity threads and characters on a scripted task with the real transport and no network.
- Diagram `docs/visuals/thread-reuse.png`.

### Measured
21 requests: Architect, then Code with 14 `read_file` calls, then Debug with 4, routed to different models.

| | 4.5.1 | 4.5.2 |
| --- | --- | --- |
| New Perplexity threads | 18 | 1 |
| Characters sent | 659 357 | 182 650 |
| Largest message | 38 193 | 15 051 |

## [4.5.1] - 2026-12-21

Hotfix: every request now fits into one Perplexity chat message.

### Fixed
- **Messages longer than the Perplexity limit were cut by the platform.** One chat message carries about 40 000 characters; anything past it is dropped from the end, so the closing instructions and the end of the task never reached the model. 4.5.0 planned against `maxPromptChars` (default 60 000) and sent first messages of 41–55k characters. Every outgoing message — first message, full resend after a broken thread, thread follow-up — is now planned inside `messageCharLimit` (default 40 000) minus a 1 500-character reserve, and a final guard trims and logs before sending.
- **AGENTS.md and other rules lost their middle.** The system prompt was cut with a middle truncation (60 % head, 40 % tail), so sections between them disappeared without notice. Rules longer than the inline budget are now sent as their beginning, an outline of headings with line numbers and the exact `read_file` call to continue; the agent reads the rest from the original file.
- **Thread follow-ups were unbounded.** The latest tool result was sent as is (30 000 characters for one `read_file` of a big file). Follow-ups are now bounded by the same budget.
- **Middle cuts of tool results, MCP output and pasted text.** Content between head and tail was lost silently. Large outputs are now saved as context documents and the message carries the beginning plus a pointer.
- **System prompt trimming.** When the system part is over its 55 % share, blocks are cut from the end in this order: MCP list → `@repo` map → rules, each with a note where to continue; the conversation keeps at least 45 %.

### Added
- **Context documents.** Tool results larger than one page, long pasted messages and `@` mentions are written to `.perplexicode/context/*.txt` (a `.gitignore` with `*` is created there; the latest 60 files are kept). The message shows the beginning, an outline with line numbers and `<read_file><path>…</path><start_line>N</start_line></read_file>`. Glob search skips this folder.
- **`read_file` pages by characters.** One page is at most `toolResultMaxChars` (default 8 000, never more than 20 % of the prompt), also for explicit `start_line` / `end_line` ranges; the result ends with the `start_line` to continue from. A single line longer than a page is cut with a note.
- **Settings.** `perplexicodeKilo.agent.messageCharLimit` (40 000), `perplexicodeKilo.agent.toolResultMaxChars` (8 000), `perplexicodeKilo.agent.rulesInlineMaxChars` (6 000); in the CLI `PCODE_MESSAGE_CHAR_LIMIT`, `PCODE_TOOL_RESULT_MAX_CHARS`, `PCODE_RULES_INLINE_MAX_CHARS`. The IDE settings page shows them next to **Max prompt size**.
- **Info notices.** The chat shows when rules were sent as a digest or when a message had to be trimmed by the final guard.
- **`npm run bench:budget`.** Measures message sizes on a scripted task without network access.

### Changed
- **`maxPromptChars` default 60 000 → 38 500** in the IDE, `pcode` and the remote core. Larger values are capped at `messageCharLimit − 1 500`.

### Measured
One scripted task: 16 768-character AGENTS.md, 45 000-character pasted log, `read_file` of a 5 000-line and a 900-line file, one shell command, `maxPromptChars` 60 000.

| | 4.5.0 | 4.5.1 |
| --- | --- | --- |
| Full context, turns 1–4 | 40 971 · 54 374 · 54 506 · 54 688 | 20 501 · 28 176 · 35 818 · 36 000 |
| Thread follow-up, turns 2–4 | 30 157 · 30 155 · 249 | 7 759 · 7 728 · 249 |
| Middle cut marker in the prompt | every turn | none |

### Security
- Context documents may contain command output. They stay inside the workspace, are git-ignored, are not found by glob search and are pruned to the latest 60 files.

## [4.5.0] - 2026-12-19

### Added
- **Experimental Windows compatibility layer, on by default.** `perplexicodeKilo.agent.windowsCompat` (default `true`), **Settings → Commands → Windows compatibility layer**, `pcode --windows-compat` / `--no-windows-compat`, `PCODE_WINDOWS_COMPAT=0|1`, and `"windowsCompat"` in `settings.json`. The IDE setting and the CLI flag win over the environment variable, which wins over `settings.json`. It has no effect on macOS and Linux; switching it off returns the 4.4 behaviour while keeping the fixes below. `pcode doctor` prints the state, its source and the detected shell.
- **Real shell on Windows (layer on).** Commands run in the first shell found — Git Bash, PowerShell 7, Windows PowerShell 5.1, then `cmd.exe` (WSL `bash.exe` is never picked) — instead of always `cmd.exe`; `PCODE_WINDOWS_SHELL` forces one. The system prompt names that shell and adds its syntax rules. PowerShell commands are passed with `-EncodedCommand`, `cmd.exe` is started under code page 65001, and output is decoded as UTF-8.
- **Hooks through `sh` on Windows (layer on).** With Git for Windows installed, hook commands run through Git Bash, so hooks shared with macOS / Linux teammates work; `/c/Users/...` paths printed by a hook are translated.
- **`pcode serve --socket <path>` on Windows (layer on).** The path maps to a named pipe `\\.\pipe\perplexicode-<hash>`; an explicit `\\.\pipe\name` is accepted with the layer on or off. The bearer token handshake is unchanged.
- **MCP on Windows (layer on).** `%VAR%` and `~` in server configs are expanded, and stopping a server ends its whole process tree (`taskkill /T /F`).
- **Rules on Windows (layer on).** Rules for `git`, `node`, `python`, `python3`, `pytest`, `go`, `cargo`, `npm`, `npx` and `tsc` also match their `.exe` / `.cmd` and upper-case spellings; CRLF between commands is treated as a line break.
- **Windows CI.** The test suites now also run on `windows-latest`, including tests that start the real shells, DPAPI and a named pipe.

### Fixed
- **Commands.** The prompt named a different shell than the one that ran the command; multi-line commands ran only their first line under `cmd /c`; non-English output was garbled (OEM code page) and characters split between chunks became `�`; duplicate `Path` / `PATH` variables; commands waiting for input hung; a timed-out command whose child kept the pipes open never returned; glob patterns with backslashes never matched; `file:///C:/…` and Git Bash `/c/…` paths in tool arguments were not understood.
- **Edits.** A byte order mark broke matching on line 1 in `apply_diff` and was injected into or dropped from files; `write_to_file`, `insert_content`, `search_and_replace` and Quick Edit changed CRLF files to mixed line ends; CRLF inside tool parameters and code fences.
- **State and files.** A byte order mark in `credentials.json` / `state.json` made the next save drop the stored accounts; atomic saves of tasks and the journal failed when antivirus or an editor held the file (`EPERM` / `EBUSY`, now retried); reserved device names (`CON`, `NUL`, …) as file names; two tasks whose paths differed only in `C:` casing shared one compaction key; the same folder opened as `c:\` and `C:\` was treated as two projects (trust list, Project mode, MCP registry); `$&` and `$$` in a prompt were expanded during template replace.
- **Hooks and worktrees.** Hook commands with quotes were mangled on the way to `cmd.exe`; a timed-out hook could hang the task.
- **`pcode` and remote core.** `pcode serve --socket` failed with `EACCES` on Windows; the sign-in page opened with the URL cut at the first `&`; language servers installed as `.cmd` shims did not start and their diagnostics were lost when the server changed the drive-letter casing of a URI.
- **MCP and skills.** Servers started through `npx` / `npm` / `uvx` `.cmd` shims failed with `ENOENT` or lost arguments with spaces; configs and lock files saved with a byte order mark were rejected; DPAPI token storage failed when Windows PowerShell 5.1 was started from a PowerShell 7 session (inherited `PSModulePath`) or was not on `PATH`, and flashed a console window; skill sources given as Windows paths or `file:///C:/…`; a failed skill update could leave the skill folder missing.
- **Sign-in from the browser.** Cookie decryption returned an empty result on Windows; Chrome 127+ App-Bound (`v20`) cookies are now reported with a clear message instead of a decryption error; Brave and Comet profiles are detected; a cookie database locked by a running browser is retried; `LOCALAPPDATA` missing from the environment.
- **IDE and chat.** Paths with spaces (`C:\Program Files\…`) in configured commands were split; a path such as `/src/foo.ts` was treated as absolute; console windows flashed when helper processes started; `@` mentions with backslashes; the bundled ripgrep was not found in editors that pack extensions into an archive; Enter during IME composition sent the message; the stop hint showed `⌘.` on Windows; backslash paths and CRLF lists in rendered replies.
- **Installer.** `install.ps1` on Windows PowerShell 5.1: native command output was treated as an error, the download was slowed by the progress bar, TLS 1.2 was not enabled, paths with brackets, and a byte order mark in `SHA256SUMS.txt`.

### Security
- **Rules could be bypassed with Windows spellings.** `permissions.deny` / `permissions.ask` rules, denied prefixes and the `sudo` check now see through `GIT.EXE push`, quoted or caret-escaped program names, `cmd /c "…"`, `powershell -Command`, `pwsh -EncodedCommand` and `wsl …`; elevation through `runas`, `gsudo` or `Start-Process -Verb RunAs` is treated like `sudo`. These checks do not depend on the compatibility switch.
- **Protected files.** Agent, MCP and hook configs can no longer be reached as `.MCP.JSON.`, `.CLAUDE\…`, through 8.3 short names or alternate data streams (`file::$DATA`); path rules understand drive letters, UNC and `\\?\` paths.
- **Worktree confinement.** `git -C C:\other`, `cd ..\..`, `cd /d D:\`, `pushd`, `Set-Location`, `$env:GIT_DIR = …`, `mklink` / `New-Item -ItemType Junction` pointing outside and similar spellings can no longer take a subagent out of its isolated worktree. On every platform, working-directory options (`--prefix`, `--cwd`, `--dir`, `--directory`, `--chdir`, `--working-directory`, `-C` of `make` / `tar` / `npm` / `pnpm`, including the `--opt=value` form) are now checked like `git -C`; before, `npm --prefix=../..` passed.
- **Project mode.** A file open from another drive or a network share is no longer picked for upload as part of the workspace.
- **Project mode upload filter.** Secret files under backslash paths, `.aws\credentials`, `_netrc` and `.ppk` keys are excluded from uploads.
- **Diagnostics bundle.** The Windows user name in `C:\Users\<name>\…` paths is redacted.

## [4.4.0] - 2026-12-15

### Added
- **Multi-Model Action Routing (Multi-Agent Model Matrix).** Assign a dedicated model, thinking toggle, and Perplexity compute mode to each action role — `architect` (planning), `code` (implementation), `debug` (root-cause analysis), `review` (code & cross-model review), `ask` (Q&A), `orchestrator` (delegation), `subtask` (subagents), `quickEdit` (inline `Ctrl+Shift+K`), and `compact` (context compaction).
- **One-click multi-agent presets.** Ready-made setups in Settings → Models and the CLI: **Balanced (Pro)** (`gpt6_2_sol` reasoning architect/debug + `claude55sonnet` coder + `geminineon` fast Q&A/compact), **Flagship (Max)** (`claude55opus` architect/review + `gpt6_2_astra` debug + `claude55sonnet` coder + `gemini4carbon` research), and **Fast & Lean (Pro)**.
- **IDE UI & live handoff visibility.** New **Multi-model action routing** matrix in Settings → Models (`PerplexiCode: Configure Multi-Model Action Routing` command and link in the model menu), active routed pill on the composer model button, role badge on `api_req` rows, and automatic switch notices when the agent hands off between modes or subagents.
- **CLI & settings parity.** Configure `modelRouting` in `.perplexicode/settings.json` or `~/.perplexicode/settings.json`, override per run with `--model-routing-preset <balanced|flagship|speed>`, `--model-route <role=model[:thinking][@compute]>`, or `--no-model-routing`, manage live inside the REPL with `/route`, and inspect with `pcode doctor`.

### Fixed
- **IDE `.md` subagent `model:` overrides.** Custom subagents with a `model:` field in frontmatter now apply their model override in the VS Code extension just like in the CLI, taking highest priority above general routing rules.

## [4.3.0] - 2026-12-15

### Added
- **Experimental Perplexity Project (Space) mode.** Opt-in settings `perplexicodeKilo.agent.projectMode`, `projectAutoUpload`, and `projectMaxFiles`, plus Settings → Context controls (**Sync Now**, **Open Space**, **Reset**). On subscribed Pro/Max/Enterprise accounts, PerplexiCode automatically creates or reuses a workspace Space (`PerplexiCode: <workspace>`) and incrementally uploads workspace code files via Perplexity's presigned S3 upload flow (SHA-256 cached in `.perplexicode/project-sync.json`, automatically excluding secrets such as `.env`, `*.key`, `*.pem`, SSH keys, and binary files). Free accounts safely skip Space creation without errors.

### Changed
- **Auto Skill enabled by default.** `perplexicodeKilo.agent.autoSkills` now defaults to `true` and is exposed in Settings → Context. Read-only `find_skill` runs automatically without blocking, while `install_skill` still asks for confirmation outside Full Auto.

### Fixed
- **Single-thread continuity (`contextStrategy: 'auto'`).** Tasks now stay in one Perplexity thread via follow-up requests from turn 2 onward instead of splitting context across new chats, resetting follow-up cleanly on account failover and scoping Space UUIDs/attachments to the owning account.
- **Windows paths, permissions, shell and replies.** Fixed `~/` and `~\` expansion, drive-letter casing mismatches (`c:\` vs `C:\`) across tools, permissions and VS Code document checks, CRLF parsing in ripgrep/`where rg`/`@\` mentions, Windows-safe atomic task persistence, and composer message queueing while the agent is busy (Enter with text queues a reply instead of aborting the task).
- **Auto Skill online discovery.** Hardened ClawHub response parsing, added multi-word fallback queries and a public GitHub `SKILL.md` search fallback, normalized `foundSkillSources` matching, and fixed `searchOnlineSkills()` to read configured `skillRegistries`.
- **Prompt & MCP budget protection.** Capped the MCP tools section (`10,000` chars default) and enforced a 55% system prompt ceiling so large MCP catalogs (such as HexStrike) cannot push out `<task>` or the latest user reply; guarded HTTP 5xx retries against cancelled requests.

## [4.2.0] - 2026-11-28

### Added
- **Full Auto.** One opt-in switch for unattended tasks: `perplexicodeKilo.agent.fullAuto` (default `false`, application scope, so only user settings can enable it), the **Full Auto** button above the composer, **PerplexiCode: Toggle Full Auto**, and `pcode --full-auto`. Nothing waits for a person: commands (including shell syntax the parser cannot check, such as `"$bin" --version`, `case`, functions, `[[ … ]]`), edits, MCP tools, web fetches, mode switches and subtasks run without approval; `ask_followup_question` is answered by the agent (first suggestion, otherwise "decide and state the assumption"); a plain mid-task reply is followed by a "continue" reminder; the request limit is extended twice; API errors are retried and one mistake recovery is automatic.
- Guardrails are **refused instead of asked** in Full Auto, with a visible `Blocked` entry and a final `[DENIED] [Full Auto]` result for the model: `permissions.ask` rules, hooks that answer `ask`, denied command prefixes, `sudo` without an explicit allow, writes to protected agent / MCP / hooks configs, secrets in commands and edits outside the workspace. `permissions.deny`, the secrets list and plan mode are unchanged.
- Skills in Full Auto: `find_skill` and `install_skill` are available without `autoSkills` (also in Orchestrator). An install needs no approval only when the source was returned by `find_skill` in the same task and the scan verdict is `clean`, at most 3 per task; everything else is refused.
- `find_skill` lists matching skills from the bundled catalog as `catalog:<id>`; `install_skill` accepts `catalog:<id>` (no download).
- With Full Auto on, a task preset installs its missing bundled subagents and skills without the dialog.
- A waiting approval is released when Full Auto is switched on, unless Full Auto would refuse it.
- README: "What's new · 4.2" section, `docs/visuals/full-auto` diagram, settings, command and troubleshooting rows. SECURITY.md: Full Auto in the threat model.

### Fixed
- Explained and documented why a command could still ask with auto-approve and **All commands (\*)** on: the rule `shell.unparseable` for commands whose program is chosen at run time. The rule is unchanged outside Full Auto.

### Security
- The deny checks used by Full Auto look at every place a command can start, including `if … then`, loops, `$(…)`, backticks, `{ …; }`, `bash -c "…"` and `eval`, so a denied prefix or `sudo` hidden in control flow is refused.
- `permissions.deny` and `permissions.ask` rules (`.claude/settings.json`, `.perplexicode/settings.json`, `--disallowedTools`) are matched against the same command positions, in every mode. `if true; then git push; fi` is now denied by `Bash(git push:*)`; before it fell through to the generic `shell.unparseable` question.
- A command with shell syntax the parser cannot check that also hits an ask rule or mentions a secret is refused in Full Auto (it still asks otherwise).
- Project files (`.perplexicode/settings.json`, `.claude/settings.json`, workspace settings) cannot enable Full Auto.

## [4.1.0] - 2026-11-27

### Added
- **Auto Skill.** Install `SKILL.md` skills from [ClawHub](https://clawhub.ai), [skills.sh](https://skills.sh), any GitHub repository folder or a `SKILL.md` URL — the same format as Claude Code and OpenClaw. Sources: `clawhub:owner/slug`, `skills-sh:owner/repo/skill`, `git:owner/repo[/path][@ref]`, GitHub tree URLs, `https://…/SKILL.md`, local folders.
- Installs are pinned (GitHub ref → commit SHA, ClawHub archive or pinned GitHub handoff), downloaded over an SSRF-checked connection with size limits and zip-slip protection, statically scanned (clean / review / blocked) and confirmed before anything is written. `skills-lock.json` records source, pinned location, SHA-256 and verdict.
- Agent tools `find_skill` and `install_skill`, enabled by `perplexicodeKilo.agent.autoSkills` (default `false`) or `pcode --auto-skills`. `install_skill` always asks, even with auto-approve or `bypassPermissions`, never runs skill scripts and is hidden in read-only modes. `perplexicodeKilo.agent.skillRegistries` chooses the registries.
- CLI: `pcode skills search | install | update | verify | remove` with `-g`, `--as`, `-y`, `--force`, `--allow-risky`.
- IDE: Library → Skills → **Online** (search, install, source badges) and **PerplexiCode: Install Skill from Source…**.
- `GITHUB_TOKEN` / `GH_TOKEN` from the environment raise the GitHub API limit and are only sent to `api.github.com`.
- README: "What's new · 4.1" section and `docs/visuals/auto-skill` diagram.

## [4.0.3] - 2026-11-27

### Changed
- **The interface is English by default everywhere.** Task state banners (`waiting for approval`, `retrying request`, `verifying result`, `needs attention`), route lines, worktree result card, Context Inspector, diagnostics preview, settings labels, Quick Edit prompts, MCP OAuth messages, model catalog notifications and `pcode` CLI output were partly in Russian and are now in English. The language the agent replies in is unchanged: `perplexicodeKilo.agent.language` (`auto` follows your message).
- Structured auto-compaction writes English section headings (`Modified files`, `Verified hypotheses`, `Constraints`, `Todo status`); summaries made by earlier versions with Russian headings are still read.
- Interrupted commands are marked `outcome not confirmed`; tasks saved by earlier versions with the Russian marker still resume safely.
- README screenshots for 3.5 – 3.8 re-rendered with the English interface.

## [4.0.2] - 2026-11-27

### Fixed
- **Tasks with no folder open no longer hang at "0 requests".** With no workspace folder the agent runs in the home directory, and the start-up file list and the automatic `@repo` map walked all of it synchronously (`~/Library`, iCloud, Photos), which could stall on macOS before the first request was sent. The home directory and filesystem roots are now skipped (`isBroadScanRoot`), `@repo` explains that no folder is open, and the `@repo` directory walk has a directory (2000) and time (1.5 s) budget.
- **Network errors no longer disable the account.** Three `Connection timed out.` errors in a row used to mark the only account as failed, so the next retry reported *No active Perplexity account can serve this request* instead of the real network problem. DNS, TCP, TLS and timeout errors now leave the account untouched and are shown as they are.
- **Clearer connection errors and faster failure.** A new socket that cannot finish the TCP + TLS handshake in 20 s fails with `could not connect to www.perplexity.ai` and is retried; a request on a reused keep-alive socket that the network dropped is retried at once; idle keep-alive sockets close after 30 s; the header timeout now says `no response from www.perplexity.ai within 60 s. Check your network, VPN or proxy.`

## [4.0.1] - 2026-11-27

Documentation-only release so the Marketplace and Open VSX pages show the 4.0 README. No code or behaviour changes.

### Documentation
- New diagrams in `docs/visuals`: road to 4.0 (`whats-new-4`), remote core security boundary (`remote-core`), worktree Apply / Discard / Conflict flow (`worktree-flow`) and the `@repo` benchmark chart (`repo-map-benchmark`), each with an SVG source.
- "Migrating to 4.0" is now in English, as a table of all eleven behaviour changes with what to do for each; the old `#миграция-на-40` anchor still works.
- Remaining Russian UI strings in feature descriptions replaced with English wording; removed a reference to a non-existent `pcode trust` command.

## [4.0.0] - 2026-11-27

### Added
- **Remote core daemon `pcode serve` & IDE client without copying Perplexity sessions (F26):** `pcode serve [--socket <path> | --ws --host <host> --port <port>]` runs the headless core over a `0600` Unix domain socket or RFC 6455 WebSocket protected by constant-time (`timingSafeEqual`) SHA-256 bearer token authentication (read from `PCODE_SERVE_TOKEN`, interactive prompt, or generated `0600` `~/.perplexicode/serve.token`; passing `--token` on argv is rejected with exit code `64`). In VS Code / Antigravity, `PerplexiCode: Remote Core: Connect to pcode serve…` (`perplexicodeKilo.remote.url`) executes file tools, commands, and LSP on the remote daemon while reverse-proxying `llm/complete` to the local IDE `PerplexityTransport` and enforcing `assertNoSessionSecretsOnWire` so Perplexity cookies and CSRF tokens never leave the IDE machine.
- **`lsp` tool in CLI (`.lsp.json`) and IDE (VS Code providers) (F27):** New `lsp` tool (`definition`, `references`, `hover`, `diagnostics`) backed by built-in `vscode.executeDefinitionProvider` / `vscode.executeReferenceProvider` / `vscode.executeHoverProvider` / `vscode.languages.getDiagnostics` in the IDE and by stdio JSON-RPC Language Servers configured via `<workspace>/.lsp.json` or `~/.perplexicode/lsp.json` in `pcode` CLI (gated on workspace trust for project servers).
- **Interactive REPL UX: `!<cmd>`, full `/rewind`, and live command timer (F28):** Prefixing any REPL line with `!<command>` runs the local shell command immediately and injects its command, exit code, and output into the active session context; `/rewind [seq|list]` rolls back both workspace files (restoring pre-checkpoint snapshots and deleting newly created files) and the session transcript/journal to the selected checkpoint; `LongCommandTimer` renders a live elapsed timer (`⏱ Выполняется … (Ns)`) on long-running commands.
- **Nightly Perplexity SSE canary workflow (F29):** `.github/workflows/canary.yml` and `scripts/canary-check.mjs` run nightly (`03:17 UTC`) and via `workflow_dispatch`. When `PPLX_CANARY_COOKIE` is absent, the job skips cleanly (`exit 0`) instead of failing; when configured, it sends one minimal probe and opens or updates a “Nightly Perplexity SSE Canary Alert” GitHub Issue with secret-redacted diagnostics if the SSE schema drifts.
- **Out-of-band SHA-256 verified model catalog updates (F30):** `pcode models update` and `PerplexiCode: Update Model Catalog from Repository` fetch `bundledModelsConfig.json` and `bundledModelsConfig.json.sha256` (`perplexicodeKilo.models.remoteCatalogUrl` / `remoteCatalogSha256Url`), verify the SHA-256 digest before activating or caching the catalog, and fall back cleanly to the built-in snapshot on hash mismatch, malformed JSON, or network error.
- **Inline selection quick-edit (`Cmd/Ctrl+I`) with streaming diff & Migration to 4.0 guide (F31):** `PerplexiCode: Quick Edit Selection (Cmd/Ctrl+I)` (`perplexicodeKilo.quickEditSelection`) streams live replacements into a side-by-side `vscode.diff` preview (`QuickEditStreamAssembler`) with **Применить правку** / **Отменить** confirmation, alongside the comprehensive `Миграция на 4.0` section in `README.md`.

### Changed
- **Model catalog snapshot 2026-11-27 (133 models):** GPT-6.2 Sol / Astra, Gemini 4 Carbon / Neon and Claude Fable 5.2 added; compute presets now route Light → Claude Sonnet 5.5, High → GPT-6.2 Astra, Ultra → Claude Fable 5.2 (high effort).

### Documentation
- README rewritten for 4.0: "What's new" sections for 3.5 – 4.0 with fresh screenshots, CLI exit codes, new commands and settings (`permissionMode`, `hooks.enabled`, `journal.enabled`, `readBatchSize`, `taskPresets`), troubleshooting for `serve`, `lsp` and catalog updates, and the «Миграция на 4.0» section.

## [3.8.0] - 2026-11-27

### Added
- **MCP OAuth 2.0 + PKCE login, logout, and automatic 401 refresh (F21):** `pcode mcp login <server>` and `pcode mcp logout <server>` (plus **PerplexiCode: MCP: Login to Server (OAuth)…** / **Logout from Server (OAuth)…** and **OAuth Login** / **OAuth Logout** buttons on HTTP/SSE server cards in Library → MCP) perform RFC 8414 / RFC 9728 metadata discovery, optional RFC 7591 dynamic client registration, and Authorization Code + PKCE S256 with a loopback `127.0.0.1` callback. Tokens are stored in VS Code `SecretStorage` in the IDE and in the OS keychain in the CLI (macOS Keychain via `security -i` stdin, Linux `secret-tool`, Windows DPAPI Credential Manager, or `0600` `~/.perplexicode/mcp-oauth.json` fallback on headless systems) — never passed via argv or written to logs/journals — and HTTP `401` responses transparently refresh the access token and retry once.
- **MCP server prompts in `/server:skill` slash menu in IDE & REPL (F22):** Connected MCP servers expose `prompts/list` entries directly in the composer `/` popup and REPL (`/skills`, `/help`, and `/<server>:<prompt> [key="val" …]`), resolving `prompts/get` with positional or named arguments and injecting the rendered prompt into the active conversation.
- **Argument-level MCP permission rules overriding `autoApprove.mcp` (F23):** `permissions.allow`, `ask`, and `deny` accept argument predicates on MCP calls — e.g. `mcp__db__query(sql:SELECT *)`, `mcp__db__query(sql:*DROP*)`, `mcp__k8s__apply({"metadata":{"namespace":"prod*"}})`, and `mcp__vault__read_resource(uri:secret://*)` — failing closed on malformed JSON when a `deny` rule constrains arguments and enforcing `deny` even when `autoApprove.mcp` or `bypassPermissions` is enabled.
- **Configurable cross-model pre-completion review (F24):** Optional setting `perplexicodeKilo.agent.crossModelReview` / `.perplexicode/settings.json` `crossModelReview` / CLI `--cross-review` (default `false`) runs an independent review of the current git diff and `verify` output using a model from a different model family than the author (`anthropic` ↔ `openai` ↔ `google` ↔ `xai`, overridable via `crossModelReviewModel` / `--cross-review-model`) before accepting `attempt_completion`.
- **Compute mode `council` audit note (F25):** Intentionally omitted — `src/api/bundledModelsConfig.json` defines `default_models` (`search`, `research`, `agentic_research`, `study`, `browser_agent`, `asi`) and `computer_harness` (`light`, `standard`, `high`, `ultra`) with no `council` compute mode identifier or wire payload schema.

## [3.7.0] - 2026-11-27

### Added
- **Isolated git worktree tasks in CLI & IDE (F16):** `pcode -w` / `--worktree [name]`, REPL `/worktree`, and the IDE composer `worktree` toggle (`perplexicodeKilo.agent.worktreeEnabled`) create a detached git worktree from `HEAD` under `<gitCommonDir>/perplexicode-worktrees/<name>`. All file tools and `execute_command` calls are strictly confined to the worktree root — blocking `..`, symlink escapes (including directory and broken symlinks), `git -C <outside>`, `git --git-dir` / `--work-tree`, `GIT_DIR` / `GIT_WORK_TREE`, `git push`, `cd` outside, and external `ln -s`. If the main checkout has uncommitted changes, an explicit pre-start warning is emitted.
- **Worktree Result Card with non-merging Apply & Discard (F17):** Completed isolated tasks render a result card showing changed files, unified diff, and `verify` status with **Применить** (`pcode worktree apply <name>`) and **Отбросить** (`pcode worktree discard <name>`). Applying runs an atomic dry-run patch check and applies changes to the main working copy without automatic `git merge`, `git commit`, or `git push`; on conflict, execution halts without mutating the main tree and lists every conflicting file.
- **Parallel Orchestrator subagents with reader/writer split (F18):** Consecutive `<new_task>` calls emitted in Orchestrator mode run concurrently up to `maxParallelSubtasks` (`perplexicodeKilo.agent.maxParallelSubtasks`, CLI `--max-parallel-subtasks`, `.perplexicode/settings.json` `maxParallelSubtasks`, default `3`). Strictly read-only targets (`ask`, read-only `.claude/agents`) run in the main tree; write-capable targets each run in their own isolated git worktree.
- **`WorktreeCreate` and `WorktreeRemove` hooks (F19):** Claude Code compatible lifecycle hooks receive session/worktree metadata on stdin, set `PERPLEXICODE_WORKTREE_PATH` and `PERPLEXICODE_WORKTREE_NAME`, can block creation with exit code `2` (or `{"decision":"block"}`), or return a custom `worktreePath`.
- **Documented `pcode -p` CI exit codes (F20):** Deterministic exit-code contract (`0` OK, `1` runtime error, `2` `verify.command` failed, `3` policy/permission/hook/`stopOnFallback` blocked, `4` `--max-turns` exceeded, `5` authentication required, `6` worktree apply conflict, `64` CLI usage error, `130` interrupted by `SIGINT`) exposed on `PCODE_EXIT_CODES` and JSON `exit_code`.

## [3.6.0] - 2026-11-27

### Added
- **Post-edit IDE diagnostics with Warning + Error diffing (F10):** After `apply_diff`, `write_to_file`, `search_and_replace`, and `insert_content`, `VsCodeAgentHost` snapshots `vscode.languages.getDiagnostics` before saving and appends only newly introduced `Error` and `Warning` entries (`diffPostEditDiagnostics`) to the tool result.
- **Structural repository map `@repo` without a vector DB (F11):** `buildRepoMap` indexes workspace symbols and signatures (TypeScript, JavaScript/CommonJS, Python, Go, Rust), resolved imports, reverse importers, and related test files (`*.test.*`, `*.spec.*`, `test/`), prioritizing the active editor file and current git diff within a strict character budget (`perplexicodeKilo.agent.repoMapMaxChars`, default `6000`; CLI `--repo-map` / `--no-repo-map` / `--repo-map-chars`).
- **Context Inspector in IDE & CLI (F12):** Task header eye button (`Инспектор контекста`), `/context` slash command, `PerplexiCode: Inspect Task Context…`, and REPL `/context [exclude|include <id>]` show exact prompt budget usage, why each block is included, what was compacted, and let you exclude or re-include individual items for subsequent requests.
- **Threshold-based structured auto-compaction (F13):** When the assembled prompt exceeds `maxPromptChars * autoCompactThreshold` (default `0.8`), `structuredAutoCompact` condenses older turns into four structured sections (`Изменённые файлы`, `Проверенные гипотезы`, `Ограничения`, `Статус todo`) while keeping the system prompt and the latest `N` dialogue steps (`autoCompactKeepSteps`, default `4`) untouched.
- **24-task reproducible `@repo` benchmark vs 3.4 baseline (F14):** `runRepoMapBenchmark` (`src/core/repoMapBench.ts`) evaluates 24 bug-fix tasks across `read_file` count before the first valid edit (`4.29 → 1.00`, `-76.7%`), prompt characters sent (`150,858 → 55,347`, `-63.3%`), and `verify.command` pass rate (`100% → 100%`), enabling `repoMapEnabled` by default only when metrics do not degrade.
- **Jittered exponential backoff & per-account RPM cap (F15):** `computeBackoffWithJitterMs` applies equal-jitter exponential backoff (`1.5s` base, `30s` ceiling) across transport retries and rate-limit cooldowns, and `RotationEngine` enforces a sliding 60-second per-account ceiling (`perplexicodeKilo.rotation.maxRequestsPerMinute`, CLI `--max-rpm`, conservative default `12` RPM) before rotating or throttling.

## [3.5.0] - 2026-11-27

### Added
- **SSE replay & stream interruption test suite (F01):** Deterministic SSE replay harness (`consumeSseStream` + `PerplexityTransport`) covering duplicate final chunks, stream cut-off mid-`apply_diff`, and reconnect after an already-applied edit, asserting exact single file modification and single command execution.
- **Safe resume without blind command re-execution (F02):** Commands started before a stream/process drop without a recorded exit status are logged as `command_unconfirmed` (`результат не подтверждён`) in `SessionJournal`. On resume (`pcode -c` / `-r` and IDE task reopen), `AgentTask` blocks blind re-execution of the unconfirmed command until the agent inspects workspace state (`read_file` / `list_files` / `search_files`).
- **Transparent task state banner in IDE & CLI (F03):** Live status card in the webview and `[статус] … (правило: …)` line in `pcode` showing `жду подтверждения`, `повторяю запрос`, `проверяю результат`, and `нужно вмешательство` with the exact reason and policy/setting rule that triggered it.
- **Explicit route visibility & `stopOnFallback` (F04):** Every request records `запрошенный режим → фактический, причина` (reporting `не сообщена` when the upstream response omits the actual model). New setting `perplexicodeKilo.agent.stopOnFallback` / `.perplexicode/settings.json` `stopOnFallback` / CLI `--stop-on-fallback` stops the task with `нужно вмешательство` instead of silently falling back to another compute mode, model, or account.
- **SSRF protection in `web_fetch` (F05):** Blocks loopback (`127.0.0.0/8`, `::1`), RFC1918 private networks, link-local and cloud metadata (`169.254.0.0/16` including `169.254.169.254`, `fe80::/10`), CGNAT, ULA, multicast, IPv4-mapped IPv6 addresses, and `.localhost`/`.internal` hosts, re-validating DNS and IP addresses on every HTTP redirect hop and pinning the validated IP on connection.
- **Segment-level shell parser for allow/deny (F06):** Splits shell commands across `;`, `&&`, `||`, `|`, `&`, and newlines, unwraps `env VAR=…` and common command wrappers, recursively inspects `sh -c` / `bash -c` / `zsh -c` scripts, evaluates every segment independently against allow/deny rules, and forces confirmation on command substitutions, `eval`, redirections, or unparseable syntax.
- **Installer SHA-256 verification (F07):** `scripts/install.sh` and `scripts/install.ps1` verify downloaded VSIX archives against release `SHA256SUMS.txt` and abort immediately on checksum mismatch.
- **Redacted diagnostics bundle with preview (F08):** `pcode doctor --bundle [-o file] [-y]` and **Скопировать диагностику** (`PerplexiCode: Copy Diagnostics Bundle…`) export versions, stage timings, tool categories, and rule decisions — strictly without cookies, headers, prompts, code, or terminal output — after showing a full preview.
- **Threat model & protected agent configs (F09):** Added `SECURITY.md` and enforced mandatory confirmation when editing or touching `.perplexicode/settings*.json`, `hooks`, `.mcp.json`, and `.claude/` even when `autoApprove.write`, `acceptEdits`, or `bypassPermissions` is enabled.

## [3.4.0] - 2026-11-07

### Added
- **Curated MCP catalog** in the Library → MCP tab and `pcode mcp catalog [category|query]`, with Development, Web, Productivity, Security and Pentest categories. Entries include upstream documentation, prerequisites, use cases, setup notes, risk labels and source-check dates. This is not a usage ranking or an upstream security audit.
- **Catalog configuration installation:** Project / Global actions in the IDE and `pcode mcp install <id> [-s user|project|local] [--set KEY=value]`. Installation adds configuration only, never downloads software, starts servers, scans targets or grants permission rules. Native integrations have explicit Setup guide states instead of misleading install buttons. Existing configurations are preserved and duplicate names are rejected.
- **IDE credential storage:** Native password prompts keep catalog tokens in VS Code SecretStorage while config files retain environment-variable references. Credentials are bound to the source file, server name and exact saved config; edits invalidate the binding and unrelated servers cannot reuse it. CLI catalog installations require environment variables and reject token arguments.
- **Security and Parrot OS guide** included in the VSIX and accessible from the catalog, covering authorised security workflows, native tools and plugins, prerequisites and the distinction between source verification and runtime testing.
- **Visual-first documentation:** A new product banner, interface gallery and architecture, workflow and catalog diagrams. README, CLI reference and Parrot instructions use closed, labelled disclosure sections; existing badges and counters are preserved.

### Fixed
- **Narrow library navigation:** Tabs wrap within the sidebar instead of overflowing.

## [3.3.0] - 2026-11-07

### Added
- **MCP (Model Context Protocol) support, Claude Code compatible.** New headless module `src/core/mcp.ts` (no `vscode` imports) with stdio and Streamable HTTP / SSE transports, `initialize` → `tools/list` / `resources/list` / `prompts/list`, `tools/call`, `resources/read`, server → client `ping` and `roots/list`, `notifications/tools/list_changed` refresh, per-server failure isolation (missing binary, crash with captured stderr, init timeout, slow tools) and deduplicated concurrent connects.
  - **Config sources**, read in this order and merged by server name: `~/.claude.json` (root and `projects[<cwd>]`), `~/.claude/.mcp.json`, `~/.claude/mcp.json`, `~/.perplexicode/mcp.json`, the `mcpServers` block of every settings file, `<project>/.mcp.json` (bare `{ "name": {...} }` maps are accepted), `.claude/.mcp.json`, `.claude/mcp.json`, `.perplexicode/mcp.json`, `.mcp.local.json`, `*.local.json`, then `--mcp-config <file|json>` / `perplexicodeKilo.mcp.extraConfigs`. `${VAR}` and `${VAR:-default}` are expanded in `command`, `args`, `env`, `url` and `headers`, like Claude Code.
  - **Trust**: stdio servers from project or local scope start only in a trusted workspace (VS Code Workspace Trust, `--trust-project` in the CLI); user, cli and http servers always start. Untrusted servers are shown with the reason instead of silently disappearing.
  - **New agent tools**: `use_mcp_tool`, `access_mcp_resource`, `list_mcp_resources`. The model may also call a tool directly as `<mcp__server__tool>{...}</mcp__server__tool>`, the same qualified name Claude Code uses. MCP tools, resources and prompts are listed in the system prompt only when at least one server is connected.
  - **Permission rules** in `allow` / `ask` / `deny`: `mcp__server__tool`, `mcp__server__*`, `mcp__server`, `mcp`, and `mcp(server)` / `mcp(server__tool)` / `mcp(server:tool)`. Plan mode blocks `use_mcp_tool` unless a rule allows it. Hooks receive `mcp__server__tool` as the tool name, so existing Claude Code `PreToolUse` matchers work.
  - **CLI**: `pcode mcp list|add|remove|get|test`, `pcode mcp add <name> [-s user|project|local] [-t stdio|http|sse] [-e K=V] [-H "Header: v"] -- <command|url> [args]`, `--mcp-config`, `--strict-mcp-config`, `--no-mcp`, REPL `/mcp [reconnect [name]]`, and `pcode doctor` reports MCP servers.
  - **VS Code**: settings `perplexicodeKilo.mcp.enabled`, `perplexicodeKilo.mcp.extraConfigs`, `perplexicodeKilo.agent.autoApprove.mcp`; command **PerplexiCode: MCP: Reconnect Servers**; a new **MCP** tab in the Library view (status, tools, resources, add / remove / reconnect, open the config file) and `/mcp` in the composer. Tool cards show the server name and MCP `isError` results as errors.
- **Compute mode selection** (requested in issues): choose how Perplexity runs the request instead of only which model answers.
  - Modes: `search` (default), `light` (GPT-6.1 Sol harness), `standard` (Claude Opus 5.5 harness), `high` (GPT-6 Astra harness), `ultra` (Claude Fable 5.1 harness, high effort), `computer` (ASI variant of the selected model), `research` (Deep Research), `agentic_research` (Max) and `labs` (Labs / Studio). Aliases: `compute`, `asi`, `max`, `deep_research`, `agentic`, `studio`, `default`, `auto`.
  - **Fallback chain** when the plan or quota does not allow a mode: ASI harness → Comet browser agent → Search with the closest chat model; Deep Research → Best with a note. The UI and CLI say which mode is actually used (`is not available on your current accounts. Using Search mode`).
  - **VS Code**: a compute pill next to the model picker, command **PerplexiCode: Select Compute Mode**, setting `perplexicodeKilo.computeMode`, status bar shows the active mode.
  - **CLI**: `--compute <mode>`, REPL `/compute [mode]`, `pcode models` lists the compute modes and their orchestrator models, and `computeMode` in `.perplexicode/settings.json`.
- **New built-in tools**: `glob_files` (gitignore-style patterns, workspace-bound), `search_and_replace` (literal or regex, optional line range, case-insensitive flag), `web_fetch` (HTTP(S) GET with redirects, size limit, HTML → readable text, `WebFetch(domain:host)` permission rules and `perplexicodeKilo.agent.autoApprove.web`).
- **Tests**: new `test/mcp.test.ts` (19 tests, including a real stdio MCP test server in `test/mcp-test-server.js` with ndjson and Content-Length framing, an in-process HTTP MCP server with sessions and SSE, config layering, trust, permissions, parser, end-to-end agent sessions and `pcode mcp` e2e) and 7 compute-mode transport tests. `npm test` now runs 96 tests.

### Fixed
- `search_and_replace` in literal mode no longer interprets `$&` / `$1` in the replacement; invalid regular expressions produce a clear error instead of an exception.
- `web_fetch` honours an already aborted signal before starting the request.
- Permission rules whose tool name contains `*` or `.` (for example `mcp__github__*`) were silently dropped by the rule parser.
- Windows: stdio MCP servers started through `npx`, `npm`, `pnpm`, `yarn` or other `.cmd` shims are resolved through `PATH` / `PATHEXT` and launched through `cmd.exe` with quoted arguments, so configs copied from Claude Code docs work without `cmd /c`.
- Bare server maps (entries with `command` / `url` but no `mcpServers` wrapper) are accepted only in dedicated `mcp.json` files and `--mcp-config`; a `verify: { "command": "npm test" }` block in `settings.json` is no longer mistaken for an MCP server.
- MCP connections answer server-initiated `ping` and `roots/list` requests instead of leaving them pending, so servers that require roots (filesystem, git) initialise correctly.

## [3.2.0] - 2026-11-06

### Fixed
- **Perplexity & OpenAI SSE transport reliability:**
  - Fixed duplicate/stuttered output and corrupted XML tags when Perplexity streams delta chunks (`delta`, `text_delta`, `patch`) alongside cumulative snapshots (`answer`, `text`), and added extraction from structured `blocks` / `step_type: FINAL` payloads.
  - Detected premature stream cut-offs inside unclosed XML tool calls (`<apply_diff>`, `<write_to_file>`, `<execute_command>`, etc.) and empty final answers, automatically retrying with non-follow-up / web fallback in `PerplexityTransport` and `PerplexityClient`.
  - Fixed `\r\n` SSE frame splitting, trailing buffer flush on stream end, and content-part array extraction in `OpenAICompatibleProvider`.
- **Tool parser resilience:**
  - Unfenced XML tool calls now take precedence over earlier tool tags inside markdown code fences (` ```xml ... ``` `), preventing echoed tool examples or Perplexity search/reasoning echoes from shadowing the real tool call.
  - Stripped residual ` ```xml <tool>...</tool> ``` ` blocks from assistant prose and recovered tool calls with minor closing-tag corruption or markdown-autolinked URLs (`<https://...>`).
- **Duplicate function definitions on insert / diff (`insert_content`, `apply_diff`, `insertCode`):**
  - `insert_content` and `PerplexiCode: Insert Code into Editor` now detect when the inserted snippet defines a single named function (`function`, `def`, `func`, `fn`, ` arrow function `) that already exists in the target file and replace the existing function body in-place instead of creating a duplicate definition. Also suppresses exact duplicate block insertions at adjacent lines.
  - `apply_diff` now detects when a `SEARCH` block matches only a function signature / header while `REPLACE` provides the full function body, expanding the replacement span across the existing function block instead of leaving the old body dangling below the new function. Also skips already-applied anchor extensions.
- **Full end-to-end automation with Auto-approve enabled:**
  - Fixed command chain auto-approval (`isCommandAutoApproved` and `permissions.ts`): safe directory navigation (`cd <dir> && ...`), leading environment assignments (`FOO=bar ...`), shell wrappers (`nohup`, `time`, `nice`, `stdbuf`, `timeout`), heredoc bodies (`cat << 'EOF'`), and standard dev/build/test prefixes (`pytest`, `cargo`, `go`, `tsc`, `eslint`, `ruff`, `vitest`, `jest`, `make`, `cmake`, `gradle`, `mvn`, `dotnet`, `composer`, `bundle`, `rake`, `uv`, `poetry`, `pip`) now auto-approve cleanly while still blocking dangerous subcommands (`$(...)`, backticks, `rm -rf`, `sudo`, `git push --force`, `git reset --hard`, `find -exec/-delete`).
  - Added an **Allow all commands (`*`)** toggle directly in the Auto-approve popover and Settings view, and ensured changing Auto-approve or Permission Mode settings immediately unblocks a waiting task via `recheckPendingApproval()`.
  - Fixed false-positive secret prompts (`*.key`, `.env`) when a command writes code accessing `.key` properties inside heredocs / inline scripts or mentions `.env` in a `git commit -m` message.
  - Fixed Cyrillic mid-task text replies (`Сейчас я проверю...`) failing to trigger the automatic continuation reminder due to ASCII-only `\b` word boundaries, and forced continuation when `todos` still have pending items.
  - Respected `.perplexicode/settings.json` `permissions.defaultMode` in the VS Code extension when the IDE permission mode is `default`.
  - Fixed settings inputs in the webview losing focus or resetting while typing when background state updates arrive.

## [3.1.0] - 2026-11-03

### Added
- **Agents, Skills & Presets view** (view title button and command **PerplexiCode: Agents, Skills & Presets**). It has three tabs with a filter:
  - Installed items, which you can open, delete or use to start a task.
  - A built-in catalog with **Project** / **Global** install and **Install all**.
  - Forms for creating your own subagents, skills and presets.
- **Catalog**: 8 subagents (`code-reviewer`, `test-writer`, `debugger`, `security-auditor`, `docs-writer`, `refactorer`, `explorer`, `planner`) and 8 skills (`commit-message`, `code-review-checklist`, `write-tests`, `security-audit`, `debug-playbook`, `api-design`, `release-checklist`, `readme-writer`). They are written as standard `.perplexicode/agents/*.md` and `.perplexicode/skills/*/SKILL.md` files.
- **Task presets**: 10 built-in presets that each set the mode, the subagent and a `{{input}}` prompt template. If a required subagent or skill is missing, it is offered for install on the first run. Your own presets are read from `~/.perplexicode/presets.json`, the `perplexicodeKilo.taskPresets` setting and `.perplexicode/presets.json`, in that order.
- **Welcome screen**: a Quick start preset grid and a "N subagents · M skills" strip with **Install starter pack**.
- **Mode menu**: a Subagents section. A task can now run as a subagent, using its prompt and tool list. The task header shows an `@agent` chip.
- **Composer**: the slash commands `/presets`, `/agents`, `/skills` and `/<preset-id>`, plus Preset / Agent chips.
- Command **PerplexiCode: Run Task Preset…**.
- CLI: `pcode agents add|catalog`, `pcode skills add|catalog`, `pcode presets`, and the `--preset <id>`, `--agent <name>` and `-g/--global` flags.
- Tests: 6 new core tests (33 total) and webview renders 12–20 with message assertions.

### Fixed
- **Duplicated todo list with Thinking models.** A model could draft `<update_todo_list>` inside `<thinking>` without closing it. The parser then joined the draft's opening tag to the real call's closing tag, so every item appeared twice and the text in between was lost. Tool calls inside `<thinking>` are now ignored. `parseTodos` also merges repeated items, keeping the first position and the most advanced status, and accepts numbered lists (`1. [ ] …`).

## [3.0.0] - 2026-11-03

### Added
- **Headless core** (`src/core/`, no `vscode` imports). The extension and the new CLI run on the same agent loop, tools, transport and journal. See [docs/CORE-3.0.md](docs/CORE-3.0.md).
- **`pcode` CLI** (`out/cli.js`, `bin: pcode`):
  - Interactive REPL with diff and command approvals (`y` / `n` / `a` / feedback) and slash commands `/mode`, `/permissions`, `/model`, `/compact`, `/clear`, `/agents`, `/skills`, `/status`, `/todos`, `/resume`.
  - Headless `-p` with `--output-format text|json|stream-json`.
  - Flags: `--permission-mode`, `--allowedTools`, `--disallowedTools`, `--max-turns` (`0` = no limit), `-c/--continue`, `-r/--resume`, `--provider perplexity|openai`, `--trust-project`.
  - Commands: `login` (hidden prompt, stdin, `PPLX_COOKIE` or `--browser`; tokens are never read from argv), `logout`, `accounts`, `sessions`, `models`, `agents`, `skills`, `doctor`.
- **Claude Code compatible configuration.** Layered `~/.claude`, `~/.perplexicode`, `.claude`, `.perplexicode` and `*.local.json` settings.
- **Permission rules and modes.**
  - Rules: `allow` / `ask` / `deny` with `Tool(specifier)`, Bash prefix and wildcard specifiers, and gitignore-style path globs.
  - Modes: `default`, `acceptEdits`, `plan`, `bypassPermissions`.
  - Built-in secret protection for `.env*`, keys, `id_rsa*`, `.ssh`, WireGuard configs, symlinks resolving to them, and Bash commands that read them.
  - VS Code: setting `perplexicodeKilo.agent.permissionMode` and command **PerplexiCode: Set Permission Mode**.
- **Hooks** for `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SubagentStop`, `SessionStart` and `SessionEnd`, using the Claude Code stdin / exit-code-2 / JSON contract. Project hooks need Workspace Trust in VS Code and trust or `--trust-project` in the CLI.
- **Verify before done.** `verify.command` runs before `attempt_completion` is accepted, and a failing check sends the agent back to fix it. Every task gets a status: verified, needs review, failed, blocked or no changes. The CLI exit code is 2 when the status is failed.
- **Subagents** from `.perplexicode/agents/*.md` and `.claude/agents/*.md`, each with its own prompt, model and an enforced tool list, called through `new_task`. **Skills** from `<dir>/<name>/SKILL.md`. **Memory** from `CLAUDE.md` and `PERPLEXICODE.md` with `@imports`.
- **Session journal** in `~/.perplexicode/sessions`:
  - Append-only JSONL (mode 0600) with redacted secrets, plus atomic snapshots.
  - IDE tasks can be resumed with `pcode -c` / `pcode -r`.
  - Commands with an unknown outcome after a crash are flagged, and the agent checks the real state before re-running them.
- **Read batching.** Up to 5 consecutive read-only tool calls from one answer run in one step (`readBatchSize`).
- **`/compact`**, also available as the VS Code command **PerplexiCode: Compact Current Task**.
- **OpenAI-compatible transport** (`--provider openai`) for Ollama, LM Studio, vLLM and similar servers, with SSE streaming.
- **PerplexiCode: Share Accounts with CLI** copies the extension's accounts to `~/.perplexicode/credentials.json` (mode 0600) after a confirmation.
- `examples/claude-code-compat` with settings, a guard hook, two subagents, a skill and `CLAUDE.md`.
- `test/core.test.ts`: 27 tests, including real `sh` hooks, a mock OpenAI server and end-to-end `pcode -p` runs. CI runs a CLI smoke test.

### Changed
- `new_task` accepts subagent names in addition to mode slugs.
- The system prompt allows up to 5 read-only tools per answer.
- Settings and auto-approve behave as in 2.x unless a rule or mode decides.

## [2.1.0] - 2026-10-28

### Changed
- New extension ID `MRX7999.perplexicode-kilo` and name **PerplexiCode Kilo**, published to [Open VSX](https://open-vsx.org/extension/MRX7999/perplexicode-kilo) under the `MRX7999` namespace. Commands, views and settings moved from `perplexicode.*` to `perplexicodeKilo.*`.
- New logo (extension icon, activity bar icon, welcome and About screens).

### Added
- Account import from the old `perplexicode.perplexicode` extension. A bundled helper ([bridge](bridge/extension.js)) takes over the old ID and copies sessions, CSRF tokens, cookies and the rotation strategy after a confirmation dialog. User settings `perplexicode.*` are copied to `perplexicodeKilo.*`. Command: **PerplexiCode: Import Accounts from PerplexiCode 1.x**.

### Fixed
- Auto-approve checkboxes and other settings failed with `Unable to write to User Settings because … is not a registered configuration` when the extension was updated without reloading the window. The value is now kept by the extension, applied immediately and moved into User Settings after the reload. The UI always resyncs to the saved value.

## [2.0.1] - 2026-10-28

### Added
- One-line installers for Antigravity IDE, VS Code, Cursor and Windsurf: `scripts/install.sh` (macOS / Linux) and `scripts/install.ps1` (Windows).
- GitHub Actions: CI (type check, tests, VSIX artifact) and tag-driven releases with `perplexicode-kilo.vsix`, versioned VSIX and `SHA256SUMS.txt`; optional publishing to Open VSX and the VS Code Marketplace.
- Marketplace metadata: homepage, issues, gallery banner, changelog.

### Fixed
- Models that Perplexity lists under a duplicate label (for example two "Claude Sonnet 4.0 Thinking" ids) now show their id in **More models**, so every entry is distinguishable.

## [2.0.0] - 2026-10-28

### Added
- Kilo Code-style agent loop with XML tools: `read_file`, `list_files`, `search_files`, `list_code_definition_names`, `apply_diff`, `write_to_file`, `insert_content`, `execute_command`, `ask_followup_question`, `attempt_completion`, `switch_mode`, `new_task`, `update_todo_list`.
- Modes: Code, Architect, Ask, Debug, Orchestrator, Review, with per-mode tool groups.
- Save / Reject approvals with inline diffs, Run / Reject for commands, granular auto-approve with allow / deny command prefixes and a request limit.
- SEARCH/REPLACE diff engine (exact, whitespace-tolerant and fuzzy matching) and per-edit checkpoints with restore.
- `@` mentions for files, folders, `@problems`, `@git-changes`, `@selection`; Explain / Fix / Improve / Add to Context editor actions and quick fixes; terminal selection to context; commit message generation.
- Workspace rules from `AGENTS.md`, `.kilocode/rules`, `.roo/rules`, `.clinerules`, `~/.kilocode/rules`.
- New webview: task header with todo progress, streaming Markdown, reasoning blocks, tool cards, follow-up suggestions, prompt enhancer, history, settings, open in editor tab.
- Current Perplexity model list (Best, GPT-6.1 Sol, GPT-6 Astra, Gemini 4 Argon, Gemini 3.8 Flash, Claude Sonnet 5.5, Claude Opus 5.5, Claude Fable 5.1, Kimi K3, GLM 5.3, Grok 4.7, Nemotron 3.5 Super VL and 77 more), Thinking toggle, Max plan locking with fallback to Best.
- Transport: thread follow-ups, self-contained resend on failure, retry with web sources, account failover.

### Changed
- Same extension ID and storage keys as 1.x: installing over 1.0.x keeps signed-in accounts.

### Removed
- Labs / Computer / Research task modes and chat image attachments from 1.x.

## [1.0.5] - upstream

Original release by [yuki-20/PerplexiCode](https://github.com/yuki-20/PerplexiCode/releases/tag/v1.0.5).

[2.0.1]: https://github.com/MRX7999/PerplexiCode-Kilo/releases/tag/v2.0.1
[2.0.0]: https://github.com/MRX7999/PerplexiCode-Kilo/compare/a092d50...v2.0.0
[1.0.5]: https://github.com/yuki-20/PerplexiCode/releases/tag/v1.0.5
