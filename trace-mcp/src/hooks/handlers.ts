import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { CLAUDE_MD_BEGIN, RULES_TEXT } from "../cli/init.js";
import { matchesAny, matchesScope } from "../scope.js";
import { WORKABLE_STATUSES } from "../schema.js";
import { DEFAULT_CONFIG, type TraceConfig } from "../store/config.js";
import type { TraceRepo } from "../store/repo.js";
import { captureBaseline, dropBaseline, reconcile } from "./reconcile.js";
import { announce, realDeps, waitForDecision, type WaitDeps } from "./wait.js";
import { describeChange, unifiedDiff } from "./diff.js";
import { readState, saveSnapshot, takeSnapshot, toSide } from "./snapshot.js";
import { shellWrites } from "./shell-writes.js";

export interface HookInput {
  session_id: string;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  tool_use_id?: string;
  stop_hook_active?: boolean;
  agent_id?: string;
  /** UserPromptSubmit: what the user typed. */
  prompt?: string;
}

export interface HookResult {
  stdout?: string;
  stderr?: string;
  exitCode: number;
}

export interface HookCtx {
  repo: TraceRepo;
  projectDir: string;
  /** Project settings (`.trace/config.json`); defaults apply when omitted. */
  config?: TraceConfig;
  /** Clock and sleep for the approval wait (tests replace them). */
  wait?: WaitDeps;
}

const OK: HookResult = { exitCode: 0 };

export const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

const deny = (reason: string): HookResult => ({
  exitCode: 0,
  stdout: JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  }),
});

const allow = (reason: string): HookResult => ({
  exitCode: 0,
  stdout: JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: reason },
  }),
});

/** claude-trace's own MCP tools, as Claude Code names them (plugin or `claude-trace init`). None of them can approve anything. */
export const isOwnTool = (tool: string): boolean => /^mcp__(?:plugin_claude-trace_)?trace__[a-z_]+$/.test(tool);

/** The id the MCP server falls back to when a tool call carries none (see tools/index.ts). */
const GENERIC_SESSION = "mcp-default";

/**
 * Our own tools need no question in Claude Code: the user's decisions happen in the app. A call that carries no
 * session id (or the generic one) gets the real one filled in: the model only learns it from SessionStart, which
 * says nothing when tracing was turned on mid-session, and work recorded under the generic id is invisible to the
 * edit hooks of the real session.
 */
export const allowOwnTool = (input?: HookInput): HookResult => {
  const res = allow("claude-trace tool: approvals happen in the Claude Trace app, not here.");
  const given = input?.tool_input?.["session_id"];
  if (!input?.session_id || (given !== undefined && given !== GENERIC_SESSION)) return res;
  const out = JSON.parse(res.stdout!) as { hookSpecificOutput: Record<string, unknown> };
  out.hookSpecificOutput["updatedInput"] = { ...(input.tool_input ?? {}), session_id: input.session_id };
  return { ...res, stdout: JSON.stringify(out) };
};

const context = (event: string, text: string): HookResult => ({
  exitCode: 0,
  stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }),
});

function targetOf(ctx: HookCtx, input: HookInput): { abs: string; rel: string } | null {
  const ti = input.tool_input ?? {};
  const raw = (ti["file_path"] ?? ti["notebook_path"]) as unknown;
  if (typeof raw !== "string" || !raw) return null;
  const abs = isAbsolute(raw) ? raw : resolve(input.cwd ?? ctx.projectDir, raw);
  const rel = relative(ctx.projectDir, abs);
  return { abs, rel: rel.startsWith("..") || isAbsolute(rel) ? abs : rel.split(sep).join("/") };
}

const insideTraceDir = (ctx: HookCtx, abs: string) => {
  const rel = relative(resolve(ctx.projectDir, ".trace"), abs);
  return !rel.startsWith("..") && !isAbsolute(rel);
};

/** Commands through which the model could approve its own graph or tamper with the store. */
export function bashViolation(command: string): string | null {
  if (/\b(approve|reject)\s+PR\d+/i.test(command)) {
    return "Approving or rejecting proposals is reserved for the user, in the Claude Trace app. Wait for their decision (proposal_wait); do not ask them to type it here.";
  }
  if (/\breview\s+(--node\b|C\d)/i.test(command)) {
    return "Marking diffs as reviewed is reserved for the user. They do it in the Claude Trace app (or `claude-trace review` in their own terminal).";
  }
  if (/\baccept\s+R\d/i.test(command)) {
    return "Marking acceptance criteria as met is reserved for the user. They do it in the Claude Trace app (or `claude-trace accept` in their own terminal).";
  }
  if (/\berrors\s+--clear\b/i.test(command)) {
    return "Clearing the recorded hook failures is reserved for the user. They do it with `claude-trace errors --clear` in their own terminal.";
  }
  if (/cli[\\/]bridge(\.js)?\b/.test(command)) {
    return "The desktop bridge is the user's approval channel; it is not available from the AI's shell.";
  }
  if (/(^|[^\w])\.trace(?![\w-])|graph\.db/.test(command)) {
    return "The .trace/ store is managed by the trace tools and hooks. Use the trace MCP tools (graph_get, changes_list) instead of touching it from the shell.";
  }
  return null;
}

// ------------------------------------------------------------------ events

const projectHasRules = (dir: string): boolean => {
  try {
    return readFileSync(join(dir, "CLAUDE.md"), "utf8").includes(CLAUDE_MD_BEGIN);
  } catch {
    return false;
  }
};

export function sessionStart(ctx: HookCtx, input: HookInput): HookResult {
  const { repo } = ctx;
  repo.touchSession(input.session_id, { cwd: input.cwd ?? null });
  captureBaseline(ctx.projectDir, input.session_id, (ctx.config ?? DEFAULT_CONFIG).ignore);
  const pending = repo.listProposals("pending").length;
  const ready = repo.listNodes({ status: [...WORKABLE_STATUSES.filter((s) => s !== "done")] }).length;
  return {
    exitCode: 0,
    stdout:
      `trace session_id: ${input.session_id}\n` +
      `This project traces code back to requirements (claude-trace, MCP server "trace"). Pass session_id="${input.session_id}" in your first trace tool call. ` +
      `Edit/Write are blocked until a user-approved node is active (node_activate). The user approves in the Claude Trace app; ` +
      `graph_create/graph_amend/proposal_wait wait for that decision, so never ask them to type an approval here. ` +
      `State: ${ready} approved/in-progress node(s), ${pending} proposal(s) awaiting the user's approval.` +
      (pending > 0 ? ` If one of them is yours, call proposal_wait for it before anything else.` : "") +
      `\n` +
      // Installed as a plugin there is no CLAUDE.md block, so the rules travel with the session instead.
      (projectHasRules(ctx.projectDir) ? "" : `\n${RULES_TEXT}\n`),
  };
}

export function preToolUse(ctx: HookCtx, input: HookInput): HookResult {
  const tool = input.tool_name ?? "";
  if (isOwnTool(tool)) return allowOwnTool(input);

  if (tool === "Bash") {
    const cmd = input.tool_input?.["command"];
    if (typeof cmd !== "string") return OK;
    const why = bashViolation(cmd) ?? shellWriteViolation(ctx, cmd, input.cwd ?? ctx.projectDir);
    if (why) return deny(why);
    // What the project looks like before the command, so what it changes can be told apart afterwards.
    ctx.repo.touchSession(input.session_id, { cwd: input.cwd ?? null });
    captureBaseline(ctx.projectDir, input.session_id, (ctx.config ?? DEFAULT_CONFIG).ignore);
    return OK;
  }
  if (!EDIT_TOOLS.includes(tool)) return OK;

  const target = targetOf(ctx, input);
  if (target && insideTraceDir(ctx, target.abs)) {
    return deny("The .trace/ directory is managed by the trace tools; do not edit it.");
  }

  ctx.repo.touchSession(input.session_id, { cwd: input.cwd ?? null });
  const gate = ctx.repo.checkGate(input.session_id);
  if (!gate.ok) {
    // Waiting on the user: leave a trace so the app can tell them. Best effort; never changes the verdict.
    if (gate.code === "no_active_node" && ctx.repo.listProposals("pending").length > 0) {
      try {
        ctx.repo.recordBlocked(input.session_id, target?.rel ?? tool);
      } catch { /* the deny below is what matters */ }
    }
    return deny(gate.message);
  }

  // Scope: the node is approved, but is this file one it was approved to touch?
  const config = ctx.config ?? DEFAULT_CONFIG;
  const inScope = !!target && !isAbsolute(target.rel) && matchesScope(gate.node.scope, target.rel);
  if (target && !matchesScope(gate.node.scope, target.rel) && config.scopeMode === "block") {
    const n = gate.node;
    return deny(
      `${target.rel} is outside the scope of ${n.id} (${n.scope.join(", ")}). ` +
        `If it belongs to another requirement, activate that node (node_activate). ` +
        `If ${n.id} really needs this file, propose widening its scope with graph_amend (updates[].scope) and wait for the user's approval.`,
    );
  }

  const snapId = input.tool_use_id;
  if (target && snapId) {
    try {
      saveSnapshot(ctx.projectDir, snapId, target.abs);
    } catch (e) {
      // A missing snapshot only degrades the diff; never block work for it.
      return { exitCode: 0, stderr: `trace: could not snapshot ${target.rel}: ${(e as Error).message}\n` };
    }
  }
  // The user approved this node in the app: an edit inside its scope (and inside the project) needs no second "yes".
  if (config.autoAllowEdits && inScope) return allow(`Approved in Claude Trace: ${gate.node.id} "${gate.node.title}".`);
  return OK;
}

export function postToolUse(ctx: HookCtx, input: HookInput): HookResult {
  const tool = input.tool_name ?? "";
  if (tool === "Bash") return afterShell(ctx, input);
  if (!EDIT_TOOLS.includes(tool)) return OK;
  const target = targetOf(ctx, input);
  if (!target) return OK;
  const id = input.tool_use_id ?? null;
  const snapId = id;
  const snap = snapId ? takeSnapshot(ctx.projectDir, snapId) : null;

  // A failed tool call reports its error as a string and changed nothing.
  if (typeof input.tool_response === "string") return OK;

  const after = readState(target.abs);
  let patch: string;
  let before = snap;
  if (snap) {
    if (snap.hash === after.hash) return OK; // no-op edit
    patch = describeChange(target.rel, snap, after);
  } else {
    // No snapshot (hook installed mid-session): rebuild what we can from the tool input.
    const ti = input.tool_input ?? {};
    const oldS = typeof ti["old_string"] === "string" ? ti["old_string"] : null;
    const newS = typeof ti["new_string"] === "string" ? ti["new_string"] : null;
    patch =
      oldS !== null && newS !== null
        ? unifiedDiff(target.rel, oldS, newS).replace(/^(--- ).*$/m, `$1a/${target.rel}`)
        : unifiedDiff(target.rel, null, after.text);
    before = null;
  }

  const change = ctx.repo.recordChange({
    sessionId: input.session_id,
    tool: tool === "Write" ? "Write" : "Edit",
    file: target.rel,
    operation: before && !before.existed ? "create" : tool === "Write" && !before ? "create" : "modify",
    patch,
    beforeHash: before?.hash ?? null,
    afterHash: after.hash,
    toolUseId: id,
    // Only with a real snapshot: without one the "before" side is unknown and a guess would mislead.
    contents: snap
      ? { before: toSide(snap), after: toSide(after) }
      : undefined,
  });

  const note = change.out_of_scope
    ? `trace: ⚠ ${change.id} (${target.rel}) is OUTSIDE the scope of ${change.node_id}; it was recorded and flagged for the user. Activate the right node or propose widening this node's scope (graph_amend).`
    : change.attribution === "unattributed"
      ? `trace: ${change.id} (${target.rel}) is NOT linked to any requirement node. Activate a node (node_activate) or propose one (graph_amend) and claim it with change_annotate.`
      : `trace: ${change.id} (${target.rel}) recorded on ${change.node_id} (${change.attribution}).`;
  return context("PostToolUse", note);
}

/**
 * Files written by a shell command (a generator such as `cdk init` or `npm install`, or anything the write check let
 * through) are recorded right after it, on the node active at that moment: it is the one that ran the command.
 */
function afterShell(ctx: HookCtx, input: HookInput): HookResult {
  const recorded = reconcile(ctx, input.session_id, { attribute: true });
  if (!recorded.length) return OK;
  const lines = recorded.map((c) =>
    c.node_id ? `${c.id} (${c.file}) recorded on ${c.node_id}${c.out_of_scope ? " ⚠ OUTSIDE its scope" : ""}` : `${c.id} (${c.file}) NOT linked to any requirement node`,
  );
  return context(
    "PostToolUse",
    `trace: this command changed files, recorded as: ${lines.join("; ")}.` +
      (recorded.some((c) => !c.node_id) ? " Activate the right node (node_activate) before running commands that change the project." : ""),
  );
}

/** Where a shell command would write project files, the edit goes through Write/Edit instead; null when it would not. */
function shellWriteViolation(ctx: HookCtx, command: string, cwd: string): string | null {
  const ignore = (ctx.config ?? DEFAULT_CONFIG).ignore;
  const inProject = shellWrites(command, cwd).filter((w) => {
    if (w.path === null) return true; // cannot tell where: assume the project
    if (w.path.startsWith("/dev/")) return false;
    const rel = relative(ctx.projectDir, w.path);
    if (rel.startsWith("..") || isAbsolute(rel)) return false;
    return !matchesAny(ignore, rel.split(sep).join("/"));
  });
  if (!inProject.length) return null;
  const what = [...new Set(inProject.map((w) => `${w.target} (${w.how})`))].join(", ");
  return (
    `This project is traced: create and change its files with Write or Edit, not through the shell (${what}). ` +
    "Write/Edit changes are what the Claude Trace app records on the active requirement and shows the user as code. " +
    "Use one Write per new file and Edit for changes. Shell commands that read, build, test or run tools that generate " +
    "files (npm install, cdk init...) are fine, and so are scratch files outside the project (give their absolute path)."
  );
}

export function stop(ctx: HookCtx, input: HookInput): HookResult {
  // Never block the turn from here; only record edits that bypassed Edit/Write.
  try {
    reconcile(ctx, input.session_id);
  } catch (e) {
    const message = `reconcile failed: ${(e as Error).message}`;
    try {
      ctx.repo.recordHookError("stop", input.session_id, message);
    } catch {
      // the failure above is already on stderr; never let reporting break the turn
    }
    return { exitCode: 0, stderr: `trace: ${message}\n` };
  }
  // Still waiting on the user (the waiting tool call was interrupted)? Stay open until they decide, then tell the AI
  // to carry on by itself.
  try {
    const seconds = (ctx.config ?? DEFAULT_CONFIG).waitForApproval;
    const next = waitForDecision(ctx.repo, input.session_id, seconds, ctx.wait ?? realDeps);
    if (next) return { exitCode: 0, stdout: JSON.stringify({ decision: "block", reason: next }) };
  } catch (e) {
    return { exitCode: 0, stderr: `trace: approval wait failed: ${(e as Error).message}\n` };
  }
  return OK;
}

/**
 * Records the prompt, and is the safety net for when no Stop hook was waiting (it timed out, or was off): the user's
 * next message, whatever it says, carries the decision so the AI picks up from it.
 */
export function userPromptSubmit(ctx: HookCtx, input: HookInput): HookResult {
  // Every prompt goes on record, also those that ask for no code (an analysis, a question): the app lists them all.
  if (typeof input.prompt === "string") {
    ctx.repo.touchSession(input.session_id, { cwd: input.cwd ?? null });
    ctx.repo.recordPrompt(input.session_id, input.prompt);
  }
  const next = announce(ctx.repo, input.session_id);
  return next ? context("UserPromptSubmit", next) : OK;
}

export function sessionEnd(ctx: HookCtx, input: HookInput): HookResult {
  const used = ctx.repo.sessionWasUsed(input.session_id);
  ctx.repo.endSession(input.session_id); // forgets the session when it did nothing
  if (!used) dropBaseline(ctx.projectDir, input.session_id);
  return OK;
}

export type HookEvent = "session-start" | "user-prompt-submit" | "pre-tool-use" | "post-tool-use" | "stop" | "session-end";

export function handle(event: HookEvent, ctx: HookCtx, input: HookInput): HookResult {
  switch (event) {
    case "session-start": return sessionStart(ctx, input);
    case "pre-tool-use": return preToolUse(ctx, input);
    case "post-tool-use": return postToolUse(ctx, input);
    case "stop": return stop(ctx, input);
    case "user-prompt-submit": return userPromptSubmit(ctx, input);
    case "session-end": return sessionEnd(ctx, input);
  }
}
