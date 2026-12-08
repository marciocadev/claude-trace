# claude-trace

Traceability between **what you asked Claude Code for** and **the code it wrote**.

When you delegate code to Claude, two questions get hard: *"was this asked for?"* and *"what haven't I looked at yet?"*. claude-trace answers both. Every request becomes a **requirement** in a graph, every Claude Code edit is tied to the requirement that justifies it, and anything with no requirement shows up in red: Claude did something you did not ask for.

claude-trace works with **Claude Code only**.

## How it works

```
 you prompt in       Claude proposes          you approve in the       Claude builds by itself
 Claude Code   ──►   requirements      ──►    Claude Trace app   ──►   (no "approve" typed in
                     (graph_create waits)     (human only)             Claude Code)
                                                                              │
 Claude Trace app ◄── graph + diffs + full code ◄── hooks record every edit ◄─┘
```

1. **MCP server** (`trace-mcp`): keeps the requirement graph (nodes with id, title, description, acceptance criteria, dependencies and file scope) in a per-project SQLite database at `.trace/graph.db`.
2. **Approval gate in the app**: Claude *proposes* nodes with `graph_create` / `graph_amend`, and that tool call **stays open until you decide in the Claude Trace app**. When you click **Approve**, the call returns with the approved nodes and the instruction to build, and Claude carries on in the same turn. You never type "approve" or "continue" in Claude Code, and Claude is told never to ask you to.
3. **Claude Code hooks**: without an approved, active node, `Edit`/`Write` are denied. Edits inside the approved node's scope go through **without Claude Code asking again** (approving in the app is the approval). Every edit is stored with its diff and the full file contents (before and after), tied to the active node. Changes made through the shell are detected at the end of the turn and recorded as "no requirement".
4. **Desktop app** (`trace-ui`, Tauri + React + React Flow): the proposals waiting for you (it jumps to them as soon as one arrives), the graph, each node's diff, a Monaco viewer with the whole file, and the changes with no requirement.

The model can never approve, reject or mark a review: there is no tool for it, the CLI commands require a terminal, and the hooks block the shell shortcut. Several Claude Code sessions can work in the same project at once; each one has its own active node.

## Requirements

- Node.js **22.5 or newer** (uses the built-in `node:sqlite`)
- Claude Code
- To build the desktop app: Rust and the Tauri 2 dependencies (on Linux/WSL: `libwebkit2gtk-4.1-dev build-essential libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev`)

## Installation

### 1. The Claude Code plugin: `claude-trace`

```
/plugin marketplace add marciocadev/claude-trace
/plugin install claude-trace@claude-trace
```

It brings the MCP server and the hooks; nothing to build. Update with `claude plugin marketplace update claude-trace` and `claude plugin update claude-trace@claude-trace`, then start a new session.

Tracing is **opt-in per project**: in a project nobody asked to trace the hooks do nothing and no `.trace/` is created. Run `/claude-trace:on` (or say "use claude-trace on this project") and the first tool call creates `.trace/`; from then on edits need a requirement approved in the app.

### 2. The desktop app: Claude Trace

Installers are built by CI on each OS (`.github/workflows/build-app.yml`), with Node bundled (nothing else to install):

| OS | File |
|---|---|
| Windows x64 | `Claude Trace_<version>_x64-setup.exe` or `.msi` |
| macOS | `Claude Trace_<version>_aarch64.dmg` / `_x64.dmg` |
| Linux x64 | `.deb`, `.rpm` or `.AppImage` |

The builds are not code-signed. Windows SmartScreen may warn ("More info → Run anyway"); on macOS open the app with right-click → **Open** the first time.

To build it yourself: `cd trace-ui && npm install && npm run tauri build`.

### 3. Optional: the `claude-trace` command

```bash
cd trace-mcp
npm install            # also builds dist/
npm install -g .       # puts `claude-trace` on your PATH
```

You only need it to approve from a terminal instead of the app, to wire a project without the plugin (`claude-trace init`), or for reports and git hooks.

## Using it on a project

### 1. Turn it on

With the plugin: open Claude Code in the project and run `/claude-trace:on`.

Without the plugin: `claude-trace init` in the project root. It merges the hooks into `.claude/settings.json`, registers the server in `.mcp.json`, writes the rules into `CLAUDE.md` (between `<!-- trace:begin -->` and `<!-- trace:end -->`) and adds `.trace/` to `.gitignore`. It is safe to repeat. The paths it writes are absolute (specific to your machine). Use the plugin or `init` in a project, not both: the hooks would run twice.

### 2. Open the project in the app

"Open project…" → the project folder (it needs `.trace/graph.db`, created at the step above). The app refreshes by itself when the database changes.

### 3. Prompt in Claude Code, approve in the app

Ask Claude Code for something as usual ("create a login endpoint with JWT"):

1. Claude reads the graph and proposes the requirements with `graph_create`. The call **waits**; Claude Code shows it as running.
2. The app switches to **Proposals** (and sends a desktop notification if it is in the background). Review the nodes, untick the acceptance criteria you do not want, link a node to an existing one if needed, then **Approve** (all, or only some nodes) or **Reject**.
3. On approval, `graph_create` returns to Claude with the approved nodes; Claude activates the first one (`node_activate`), implements it, checks its criteria, marks it `done` and goes on to the next. On rejection, Claude asks you what to change.

You type nothing in Claude Code in between. Press Esc in Claude Code to stop waiting.

**Long waits.** One wait lasts `waitForApproval` seconds (default 1800). If you have not decided by then, the call returns `pending` and Claude calls `proposal_wait` to keep waiting, still without asking you anything. If the wait was interrupted (Esc), the Stop hook keeps the turn open for up to 840 s more, and after that **any** next message you send carries the decision. Set `"waitForApproval": 0` in `.trace/config.json` (or `TRACE_APPROVAL_WAIT=0`) to turn waiting off.

**Edit prompts.** Edits inside the scope of the approved, active node are allowed by the hook, so Claude Code does not ask about them. Edits out of scope, outside the project, and shell commands keep Claude Code's normal permissions. Set `"autoAllowEdits": false` (or `TRACE_AUTO_ALLOW_EDITS=0`) to keep Claude Code's edit prompts too. The claude-trace MCP tools themselves are always allowed without a prompt (none of them can approve anything).

### Approving from a terminal instead

In a terminal of **your own** (not Claude's):

```bash
claude-trace proposals                   # what is waiting
claude-trace show PR1                    # request, nodes and proposed changes
claude-trace approve PR1                 # approve everything
claude-trace approve PR1 --nodes R1,R3   # or only some nodes
claude-trace approve PR1 --drop-criteria R1:2,3
claude-trace reject PR1
```

The waiting Claude session picks it up exactly as from the app. `approve` requires an interactive terminal; if Claude tries to run it through the shell, the hook blocks it.

### Follow along and review

In the app you can see the requirement graph, read the prompt behind each node and the diffs it generated, open any change in **Monaco** (whole file, side by side or inline), **mark diffs as reviewed**, and assign a change with no owner to a requirement. From a terminal:

```bash
claude-trace nodes                      # requirements and status
claude-trace changes --node R2 --patch  # what R2 generated
claude-trace changes --unattributed     # what nobody asked for
claude-trace sessions                   # who is working on what
claude-trace review C1,C2               # mark diffs as reviewed (--undo reverts)
claude-trace export --out graph.json    # the full graph as JSON
```

Every command accepts `--json` and `--project <dir>`.

## File scope per requirement

Each node can declare a `scope`, a list of globs (`["src/auth/**", "test/auth/**"]`). An empty scope means no restriction.

- `*.md` (no slash) matches the file name at any depth; `src/**` (with a slash) starts at the project root; `**` crosses directories; `{a,b}` gives alternatives; a trailing slash covers the whole directory.
- Default mode: **warn** (the out-of-scope edit is flagged, and Claude Code asks you as usual). To **block**, set `{ "scopeMode": "block" }` in `.trace/config.json` or `TRACE_SCOPE_MODE=block`.

## Ignoring noise in "no requirement"

At the end of every turn claude-trace looks at what git says changed and records anything no `Edit`/`Write` explains as an unattributed change. Common lockfiles and `.DS_Store` are skipped; add your own globs:

```json
{ "scopeMode": "warn", "ignore": ["dist/**", "*.generated.ts"], "ignoreDefaults": true }
```

A file Claude edited through `Edit`/`Write` is always recorded, even if it matches.

## Acceptance criteria

A node cannot reach `done` while any of its acceptance criteria is unmet. You choose the criteria when you approve; after that Claude checks them itself, running whatever proves each one and recording it with `criterion_verify` and the evidence. In the app a criterion checked by Claude shows **verified by AI** with its evidence; untick any you disagree with. You can tick criteria yourself in the app or with `claude-trace accept R1 1,2`.

- `"criteriaVerifier": "user"` (or `TRACE_CRITERIA_VERIFIER=user`): only you mark criteria; `criterion_verify` is not offered.
- `"criteriaMode": "warn"` (or `TRACE_CRITERIA_MODE=warn`): `done` goes through with unmet criteria, listing them.

## Every prompt is on record

Every prompt you send is recorded when you send it, also one that asks for no code ("analyse the stack", "explain this"). In the graph each prompt is a violet node, linked to the requirements it created (solid) or changed (dashed, "changed"); in the **List** view a prompt that created no requirement gets a row of its own, so the list reads as the history of what you asked. Click a prompt to see its text, what came of it and the code changed during its turn. **Show prompts** on the canvas hides them.

## Changing what was already built

A request that changes work already built is a **new** requirement, not a rewrite of the old one. Ask for an API Gateway (R2 builds it with an HttpApi), then ask to "use a RestApi instead": Claude proposes R5 "Replace the HttpApi with a RestApi" with `depends_on: [R2]`, and when it replaces R2 entirely, drops R2 as superseded by R5. The new prompt, the new node and its code all show up in the app, and R2 still records what was asked and built at first. A `done` node cannot be rewritten (`graph_amend` refuses changes to its title, description, criteria or scope); `updates` are for nodes not built yet.

## Connected requirements

Claude is told to read the graph first and put an existing node in `depends_on` (or amend it) when new work builds on it. When that is missed, a proposal whose node touches files an existing requirement changed, with no dependency between them, is flagged with a **Link to R2** button; on the graph such requirements are joined by an amber dotted **same files** edge.

## Commits and PR reports

```bash
claude-trace init --git-hook
```

- `prepare-commit-msg` appends `Trace-Node: R2, R3` for the nodes behind the **staged** files.
- `post-commit` records which commit carried each change; the app shows each node's commits.
- Both hooks are fail-safe (`|| true`) and keep any hook of yours.

`claude-trace report [--since <ref>]` prints Markdown for a PR description. `claude-trace export --format md|html [--no-content] [--out <file>]` exports the graph as Markdown (with a mermaid diagram) or one self-contained HTML file; **Export…** in the app does the same.

## The app

- **Proposals** opens by itself when a proposal arrives; Claude is waiting on it.
- **Detail**, **Sessions**, **Timeline** (how Claude got there, oldest first) and **Errors** (hook failures).
- Search by id, title, description or file touched; filter by status, kind, session, "to review" and "no changes"; **List** view as a sortable table. `/` or Ctrl/Cmd+K focuses the search.
- **Done without evidence**: a `done` node with no code changes or unmet criteria is flagged.
- **Notifications** while the app is in the background when a proposal needs you, or Claude tried to edit while waiting.
- Light/dark/system theme; drag nodes to arrange the graph (saved per project; **Reset layout** undoes it).
- A Windows app can open a project inside WSL (`\\wsl.localhost\<distro>\...`): its database is then read inside that distro with the Node installed there.

## When a hook fails

The hooks **fail open**: a broken tracer must not stop your work. Every failure is recorded (in the database, or `.trace/hook-errors.log` when the database is the problem) and shown in the app (a red "tracking failed N×" chip and the **Errors** tab) and by `claude-trace errors`. **Strict mode** (`TRACE_STRICT=1` or `"strict": true`) blocks the tool call instead when `PreToolUse` fails.

## MCP tools Claude gets

| Tool | Purpose |
| --- | --- |
| `graph_create` | proposes the requirements of a request and **waits** for your decision in the app |
| `graph_amend` | proposes changing, dropping or widening the scope of existing nodes, and waits likewise |
| `proposal_wait` | keeps waiting for a decision when one wait ran out |
| `node_activate` | declares which approved node it is working on |
| `node_set_status` | marks `in_progress` or `done` |
| `criterion_verify` | marks an acceptance criterion met, with the evidence |
| `change_annotate` | assigns a change to a node, with a rationale |
| `graph_get`, `changes_list` | read the graph and the changes |

There is no tool to approve, reject or review: that is yours alone.

## Configuration (`.trace/config.json`)

| Key | Env | Default | Meaning |
| --- | --- | --- | --- |
| `waitForApproval` | `TRACE_APPROVAL_WAIT` | `1800` | seconds one approval wait lasts; `0` = no waiting |
| `autoAllowEdits` | `TRACE_AUTO_ALLOW_EDITS` | `true` | approved, in-scope edits skip Claude Code's prompt |
| `scopeMode` | `TRACE_SCOPE_MODE` | `warn` | `warn` or `block` out-of-scope edits |
| `criteriaMode` | `TRACE_CRITERIA_MODE` | `block` | `block` or `warn` on `done` with unmet criteria |
| `criteriaVerifier` | `TRACE_CRITERIA_VERIFIER` | `ai` | `ai` or `user` |
| `strict` | `TRACE_STRICT` | `false` | a failing `PreToolUse` blocks instead of letting the edit through |
| `ignore`, `ignoreDefaults` | | `[]`, `true` | globs skipped by the end-of-turn reconciliation |

The environment variable wins over the file.

## Repository layout

```
plugin/      the Claude Code plugin (claude-trace): bundled server and hooks, committed
trace-mcp/   MCP server, `claude-trace` CLI, hooks and the bridge the app uses (TypeScript)
trace-ui/    Claude Trace desktop app: Tauri 2 + React + React Flow + Monaco (see trace-ui/README.md)
```

## Development

```bash
cd trace-mcp && npm run typecheck && npm test
cd trace-ui  && npm run typecheck && npm test
cd trace-ui  && npm run tauri dev       # the app, from source (needs `node` on the PATH and trace-mcp built)
cd trace-ui  && npm run dev             # browser only, with demo data (read-only)
```

After touching `trace-mcp`, run `npm run build:plugin` there: it rebuilds `dist/` and the committed plugin bundle (`plugin/dist`), and stamps `plugin/.bundle-hash.json`, which a test checks. Claude Code only fetches a plugin again when its **version** changes; `node scripts/bump-version.mjs patch|minor|major` bumps it everywhere, and the release workflow does it on every merged pull request.

### End-to-end test (real Claude Code)

```bash
cd trace-mcp
npm run e2e                         # all scenarios
E2E_ONLY=approval-wait npm run e2e  # one scenario
```

It needs `claude` on the PATH and logged in, and makes real model calls. Each scenario builds a throwaway git project, runs `claude-trace init` in it, drives `claude -p`, and asserts on the database:

| Scenario | Checks |
| --- | --- |
| `gate` | `Write` is denied without an approved, active node |
| `approved-edit` | after approval and `node_activate`, the edit is recorded with diff and full contents |
| `approval-wait` | `graph_create` waits for the approval, then Claude builds in the same run with no new message |
| `shell-edit` | a shell edit with no node is reconciled at `Stop` as unattributed |
| `approve-denied` | `claude-trace approve` from Claude's shell is denied and the proposal stays pending |
| `criteria-block` | `node_set_status(done)` is refused while an acceptance criterion is unmet |
| `hook-failure` | with an unreadable database the edit still goes through, and the failure is logged |
| `strict-block` | with `TRACE_STRICT=1` the same failure blocks the edit and says why |
| `two-sessions` | two simultaneous sessions keep separate active nodes |

Options: `E2E_MODEL=haiku`, `E2E_KEEP=1`.

## Known limits

- The hooks fail open by default (see above).
- With several sessions editing at once, a shell-made change is credited to the session whose turn end saw it, and flagged **author unsure** when another session was open.
- Sensitive content (keys, credentials), binary files and files over 2 MB do not have their text stored, only the record of the change.
- While `graph_create` waits, the Claude Code session looks busy; Esc interrupts it (the Stop hook then waits as a fallback).
