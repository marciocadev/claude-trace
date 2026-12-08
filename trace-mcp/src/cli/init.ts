import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_CONFIG_FILE } from "../enable.js";

export const CLAUDE_MD_BEGIN = "<!-- trace:begin -->";
export const CLAUDE_MD_END = "<!-- trace:end -->";

/** The rules the model must follow. In CLAUDE.md (via `claude-trace init`) or injected at session start (plugin). */
export const RULES_TEXT = `## Requirement traceability (claude-trace)

This project ties every code change to the requirement that justifies it. Rules:

1. **Before editing any file**, break the user's request down by calling \`graph_create\` (the \`trace\` MCP server)
   (pass the literal prompt in \`prompt_text\`; one node per requirement, with \`depends_on\` and \`scope\`). Read the
   current graph first (\`graph_get\`): when new work builds on or modifies an existing node, list that node's id in
   \`depends_on\` so the graph shows the connection.
   **A request that changes work already built is a new node, never a rewrite of the old one.** E.g. "use a RestApi
   instead of the HttpApi" after R2 built the HttpApi: propose a new node "Replace the HttpApi with a RestApi" with
   \`depends_on: ["R2"]\` (and, when it replaces R2 entirely, list R2 in \`drops\` with \`superseded_by\` the new node, in
   the same \`graph_amend\`: a \`done\` node is never removed, it is kept and marked as changed by the new node). The new prompt and node then show up in the app with the code they generate. Use \`updates\` only to
   fix a node not built yet, or to widen the scope of the node you are working on; a \`done\` node cannot be rewritten.
   \`scope\` lists, as globs, the files the node may touch (e.g. \`["src/auth/**", "test/auth/**"]\`). Editing
   outside it is flagged to the user (or blocked). If you need another file, activate the right node or propose
   widening the scope with \`graph_amend\`.
2. Only the user approves, in the **Claude Trace app**. \`graph_create\` / \`graph_amend\` **wait** for that decision and
   return it in \`decision\`. Follow \`decision.next\` at once: when approved, build without waiting for another message;
   when \`decision.status\` is still \`pending\`, call \`proposal_wait\` as it says. **Never ask the user to type "approve",
   "continue" or anything else in this conversation**, never try to approve yourself, and do not edit before the approval.
3. With the node approved, call \`node_activate\` (with the \`session_id\` given at the start of the session) before each
   group of edits. Edit/Write are blocked without an active node. Create and change project files only with Write/Edit,
   never through the shell (\`cat >\`, \`sed -i\`, scripts that write files): only those edits show up as code in the app.
4. If the work needs something outside the graph, propose a \`kind: "implicit"\` node via \`graph_amend\` **before** editing
   (it waits for approval like any proposal).
5. When a node is implemented, check each of its acceptance criteria yourself (run the tests or commands that prove it) and
   record each one that holds with \`criterion_verify\`, saying what you ran and saw. Fix the code when one fails; never mark one
   you did not check. Then call \`node_set_status\` with \`done\` and go on to the next approved node. If \`criterion_verify\` is
   not available, the project leaves criteria to the user: tell them what to check. If a change ended up with no node, use
   \`change_annotate\`.
6. Do not use the shell to touch \`.trace/\` or to approve/reject proposals.`;

export const CLAUDE_MD_BLOCK = `${CLAUDE_MD_BEGIN}
${RULES_TEXT}
${CLAUDE_MD_END}
`;

type Json = Record<string, unknown>;

interface HookSpec {
  event: string;
  matcher?: string;
  arg: string;
  timeout: number;
}

const HOOKS: HookSpec[] = [
  { event: "SessionStart", arg: "session-start", timeout: 30 },
  { event: "UserPromptSubmit", arg: "user-prompt-submit", timeout: 10 },
  // Also claude-trace's own MCP tools, so Claude Code does not ask about them (approvals happen in the app).
  { event: "PreToolUse", matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash|mcp__(plugin_claude-trace_)?trace__.*", arg: "pre-tool-use", timeout: 30 },
  { event: "PostToolUse", matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash", arg: "post-tool-use", timeout: 30 },
  // Long on purpose: as a fallback, Stop waits (up to waitForApproval, max 840 s) for the user to decide a pending proposal.
  { event: "Stop", arg: "stop", timeout: 900 },
  { event: "SessionEnd", arg: "session-end", timeout: 10 },
];

const isOurs = (h: unknown): boolean =>
  typeof h === "object" && h !== null && String((h as Json)["command"] ?? "").includes("hooks/main.js");

function readJson(path: string): Json {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8").trim();
  return text ? (JSON.parse(text) as Json) : {};
}

/** Merges the trace hooks into an existing settings object, replacing earlier trace entries only. */
export function mergeSettings(settings: Json, distDir: string): Json {
  const hooks = { ...((settings["hooks"] as Json | undefined) ?? {}) };
  for (const spec of HOOKS) {
    const groups = (((hooks[spec.event] as Json[] | undefined) ?? []) as Json[])
      .map((g) => ({ ...g, hooks: ((g["hooks"] as unknown[]) ?? []).filter((h) => !isOurs(h)) }))
      .filter((g) => (g["hooks"] as unknown[]).length > 0);
    groups.push({
      ...(spec.matcher ? { matcher: spec.matcher } : {}),
      hooks: [{ type: "command", command: `node "${join(distDir, "hooks", "main.js")}" ${spec.arg}`, timeout: spec.timeout }],
    });
    hooks[spec.event] = groups;
  }
  return { ...settings, hooks };
}

/** The hooks as a Claude Code plugin declares them (`hooks/hooks.json`), pointing at the plugin's own bundle. */
export function pluginHooks(): Json {
  const hooks: Json = {};
  for (const spec of HOOKS) {
    hooks[spec.event] = [
      {
        ...(spec.matcher ? { matcher: spec.matcher } : {}),
        hooks: [{ type: "command", command: `node "\${CLAUDE_PLUGIN_ROOT}/dist/hook.mjs" ${spec.arg}`, timeout: spec.timeout }],
      },
    ];
  }
  return { hooks };
}

export function mergeMcp(mcp: Json, distDir: string): Json {
  const servers = { ...((mcp["mcpServers"] as Json | undefined) ?? {}) };
  servers["trace"] = { command: "node", args: [join(distDir, "index.js")] };
  return { ...mcp, mcpServers: servers };
}

function mergeBlock(existing: string, block: string): string {
  const b = existing.indexOf(CLAUDE_MD_BEGIN);
  const e = existing.indexOf(CLAUDE_MD_END);
  if (b >= 0 && e > b) return existing.slice(0, b) + block.trimEnd() + existing.slice(e + CLAUDE_MD_END.length);
  return existing ? existing.replace(/\n*$/, "\n\n") + block : block;
}

export const mergeClaudeMd = (existing: string): string => mergeBlock(existing, CLAUDE_MD_BLOCK);

export function mergeGitignore(existing: string): string {
  if (existing.split("\n").some((l) => l.trim() === ".trace/" || l.trim() === ".trace")) return existing;
  return existing.replace(/\n*$/, existing ? "\n" : "") + ".trace/\n";
}

export interface InitResult {
  written: string[];
}


const json = (merge: (j: Json) => Json) => (old: string) => JSON.stringify(merge(old.trim() ? (JSON.parse(old) as Json) : {}), null, 2) + "\n";

/** Idempotently wires the project for Claude Code: hooks, MCP server, CLAUDE.md rules and .gitignore. */
export function runInit(projectDir: string, distDir: string): InitResult {
  const files: [string, (old: string) => string][] = [
    [join(projectDir, ".claude", "settings.json"), json((j) => mergeSettings(j, distDir))],
    [join(projectDir, ".mcp.json"), json((j) => mergeMcp(j, distDir))],
    [join(projectDir, "CLAUDE.md"), mergeClaudeMd],
    [join(projectDir, ".gitignore"), mergeGitignore],
  ];
  const written: string[] = [];
  for (const [path, merge] of files) {
    const old = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (path.endsWith(".json") && old.trim()) readJson(path); // fail early with a clear error on invalid JSON
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, merge(old));
    written.push(path);
  }
  // Project settings, created once and never overwritten: the user owns this file after init.
  const config = join(projectDir, ".trace", "config.json");
  if (!existsSync(config)) {
    mkdirSync(dirname(config), { recursive: true });
    writeFileSync(config, JSON.stringify(DEFAULT_CONFIG_FILE, null, 2) + "\n");
    written.push(config);
  }
  return { written };
}
