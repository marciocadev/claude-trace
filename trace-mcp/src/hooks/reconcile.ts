import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChangeContent, ChangeOperation, ContentSide, GraphChange } from "../schema.js";
import { matchesAny } from "../scope.js";
import { DEFAULT_CONFIG } from "../store/config.js";
import type { HookCtx } from "./handlers.js";
import { unifiedDiff } from "./diff.js";
import { classify, isSensitivePath, readState, sha256, toSide, type Snapshot } from "./snapshot.js";

interface DirtyFile {
  path: string;
  status: "created" | "modified" | "deleted";
}

/** A file as the session found it: its hash, and its text when small enough to diff against later. */
interface BaseEntry {
  hash: string | null;
  size?: number;
  mtimeMs?: number;
  text?: string;
}

/**
 * What the project looked like when the session began, so only what changed since is reported.
 * - `git`: the files already dirty then (everything else is as at HEAD);
 * - `fs`: no git repository, so every project file (skipping dependency and build folders);
 * - `off`: no git and too many files to watch: nothing is reconciled.
 */
interface Baseline {
  mode: "git" | "fs" | "off";
  files: Record<string, BaseEntry>;
}

/** Folders never walked in a project without git: dependencies, build output, caches, tool state. */
const SKIP_DIRS = new Set([
  ".git", ".trace", ".hg", ".svn", "node_modules", "cdk.out", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache",
  ".next", ".nuxt", ".svelte-kit", "dist", "build", "out", "target", "coverage", ".cache", ".turbo", ".gradle", ".idea", ".terraform",
]);
/** Above this, a project without git is not watched (each shell command would walk it). */
const MAX_FS_FILES = 20_000;
/** Text kept per file in the baseline so a later change can be diffed against it. */
const MAX_BASE_TEXT = 256 * 1024;
/** Total text kept in one fs baseline. */
const MAX_BASE_TOTAL = 32 * 1024 * 1024;

function git(projectDir: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", projectDir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null; // not a git repo, git missing, or no HEAD yet
  }
}

/** Files that differ from HEAD right now (tracked changes + untracked), excluding .trace/. Null without git. */
export function dirtyFiles(projectDir: string): DirtyFile[] | null {
  const out = git(projectDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (out === null) return null;
  const files: DirtyFile[] = [];
  const parts = out.split("\0").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    if (xy.includes("R") || xy.includes("C")) {
      const from = parts[++i]; // the entry after a rename/copy is its origin
      files.push({ path, status: "created" });
      if (from && xy.includes("R")) files.push({ path: from, status: "deleted" });
      continue;
    }
    const status = xy === "??" || xy.includes("A") ? "created" : xy.includes("D") ? "deleted" : "modified";
    files.push({ path, status });
  }
  return files.filter((f) => !f.path.startsWith(".trace/"));
}

/** Every project file (relative, `/`-separated) outside the skipped folders and `ignore`; null past the cap. */
function walk(projectDir: string, ignore: readonly string[]): Map<string, { size: number; mtimeMs: number }> | null {
  const found = new Map<string, { size: number; mtimeMs: number }>();
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(join(projectDir, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(path);
      } else if (e.isFile() && !matchesAny(ignore, path)) {
        try {
          const st = statSync(join(projectDir, path));
          found.set(path, { size: st.size, mtimeMs: st.mtimeMs });
        } catch { /* gone meanwhile */ }
        if (found.size > MAX_FS_FILES) return null;
      }
    }
  }
  return found;
}

/** Files that differ from the fs baseline: created, deleted, or with other content (cheap check on size and mtime first). */
function fsDirty(projectDir: string, base: Baseline, ignore: readonly string[]): DirtyFile[] {
  const now = walk(projectDir, ignore);
  if (now === null) return [];
  const files: DirtyFile[] = [];
  for (const [path, st] of now) {
    const was = base.files[path];
    if (!was) files.push({ path, status: "created" });
    else if (was.size !== st.size || was.mtimeMs !== st.mtimeMs) {
      if (currentHash(projectDir, path) !== was.hash) files.push({ path, status: "modified" });
    }
  }
  for (const path of Object.keys(base.files)) if (!now.has(path)) files.push({ path, status: "deleted" });
  return files;
}

const baselineFile = (projectDir: string, sessionId: string) =>
  join(projectDir, ".trace", "baseline", `${sessionId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);

function readBaseline(projectDir: string, sessionId: string): Baseline | null {
  const file = baselineFile(projectDir, sessionId);
  if (!existsSync(file)) return null;
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (raw && typeof raw === "object" && "mode" in raw && "files" in raw) return raw as Baseline;
  // Older format: the git-dirty files and their hashes.
  const files: Record<string, BaseEntry> = {};
  for (const [p, h] of Object.entries(raw as Record<string, string | null>)) files[p] = { hash: h };
  return { mode: "git", files };
}

/** When the file last changed on disk (ISO), or null when it does not exist (deleted). */
function modifiedAt(projectDir: string, rel: string): string | null {
  try {
    return statSync(join(projectDir, rel)).mtime.toISOString();
  } catch {
    return null;
  }
}

const readFileOrNull = (abs: string): Buffer | null => (existsSync(abs) ? readFileSync(abs) : null);
const currentHash = (projectDir: string, rel: string): string | null => readState(join(projectDir, rel)).hash;

/** Hash plus, for a small text file that is not sensitive, its text. */
function entryOf(projectDir: string, rel: string, budget: { left: number }): BaseEntry {
  const s = readState(join(projectDir, rel));
  const e: BaseEntry = { hash: s.hash };
  if (s.text !== null && s.text.length <= MAX_BASE_TEXT && s.text.length <= budget.left) {
    e.text = s.text;
    budget.left -= s.text.length;
  }
  return e;
}

/**
 * Remembers what the project looked like when the session began (see `Baseline`), so pre-existing work is not
 * reported as something the AI did. Kept across resume/compact; taken at most once per session. Also called before
 * the session's first shell command and trace tool call, for a session that began before tracing was turned on.
 */
export function captureBaseline(projectDir: string, sessionId: string, ignore: readonly string[] = DEFAULT_CONFIG.ignore): void {
  const file = baselineFile(projectDir, sessionId);
  if (existsSync(file)) return;
  const budget = { left: MAX_BASE_TOTAL };
  let base: Baseline;
  const dirty = dirtyFiles(projectDir);
  if (dirty !== null) {
    const files: Record<string, BaseEntry> = {};
    for (const f of dirty) files[f.path] = entryOf(projectDir, f.path, budget);
    base = { mode: "git", files };
  } else {
    const found = walk(projectDir, ignore);
    if (found === null) base = { mode: "off", files: {} };
    else {
      const files: Record<string, BaseEntry> = {};
      for (const [path, st] of found) files[path] = { ...entryOf(projectDir, path, budget), size: st.size, mtimeMs: st.mtimeMs };
      base = { mode: "fs", files };
    }
  }
  mkdirSync(join(projectDir, ".trace", "baseline"), { recursive: true });
  writeFileSync(file, JSON.stringify(base));
}

/** Forgets a session's baseline (an unused session leaves nothing behind). */
export function dropBaseline(projectDir: string, sessionId: string): void {
  rmSync(baselineFile(projectDir, sessionId), { force: true });
}

/** File content at HEAD (null if untracked there or git cannot say). */
export function headBytes(projectDir: string, rel: string): Buffer | null {
  try {
    return execFileSync("git", ["-C", projectDir, "show", `HEAD:${rel}`], {
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

const NOTE = {
  binary: "binary file; content not diffed",
  too_large: "large file; content not diffed",
  sensitive: "sensitive file; content not stored",
} as const;

/** The patch between two sides, or a note when either side's text is not available. */
function patchBetween(path: string, before: Snapshot | null, after: Snapshot, status: DirtyFile["status"]): string {
  const a = status === "created" ? "/dev/null" : `a/${path}`;
  const b = status === "deleted" ? "/dev/null" : `b/${path}`;
  if (isSensitivePath(path)) return `(${NOTE.sensitive})\n--- ${a}\n+++ ${b}\n`;
  const skipped = after.skipped ?? before?.skipped;
  if (skipped) return `(${NOTE[skipped]})\n--- ${a}\n+++ ${b}\n`;
  if (status === "deleted") return before?.text != null ? unifiedDiff(path, before.text, null) : `(deleted ${path})\n`;
  if (before === null) {
    return status === "created"
      ? unifiedDiff(path, null, after.text)
      : `(previous content unknown: the project is not a git repository and the file was not seen before)\n` + unifiedDiff(path, null, after.text);
  }
  return unifiedDiff(path, before.existed ? before.text : null, after.text);
}

const fromSide = (s: ContentSide, path: string): Snapshot => ({
  existed: s.exists,
  text: s.text,
  hash: s.text !== null ? sha256(s.text) : null,
  skipped: s.skipped ?? (s.exists && s.text === null && isSensitivePath(path) ? "sensitive" : null),
});

/**
 * Records every changed file whose content is not explained by a change already recorded or by the session
 * baseline, as `Bash-reconciled` changes, and returns them.
 *
 * - After a shell command (`attribute: true`) they go on the node active in that session: it ran the command.
 * - At turn end (default) their origin is unknown, so they stay unattributed. Known limit: the session whose Stop
 *   sees the file gets the credit, flagged `author_ambiguous` when another session was open at the time.
 *
 * The diff is against the last recorded state of the file, else what the session started from (git HEAD, or the
 * fs baseline in a project without git).
 */
export function reconcile(ctx: HookCtx, sessionId: string, opts: { attribute?: boolean } = {}): GraphChange[] {
  const ignore = (ctx.config ?? DEFAULT_CONFIG).ignore;
  let baseline = readBaseline(ctx.projectDir, sessionId);
  let dirty = dirtyFiles(ctx.projectDir);
  if (dirty === null) {
    // No git: compare with what the session started from. Without that starting point every file would look new,
    // so take it now and report from here on.
    if (baseline === null || baseline.mode === "git") {
      if (baseline === null) captureBaseline(ctx.projectDir, sessionId, ignore);
      return [];
    }
    if (baseline.mode === "off") return [];
    dirty = fsDirty(ctx.projectDir, baseline, ignore);
  }
  baseline ??= { mode: "git", files: {} };

  const recorded: GraphChange[] = [];
  for (const f of dirty) {
    const cur = currentHash(ctx.projectDir, f.path);
    const last = ctx.repo.listChanges({ file: f.path }).at(-1);
    const base = baseline.files[f.path];
    const expected = last ? last.after_hash : base ? base.hash : undefined;
    // `undefined` = nobody accounts for this file. For a deleted file, `null` means "known absent".
    if (expected !== undefined && expected === cur) continue;

    // Unexplained, but the project said it is noise. Skipped here only: Edit/Write changes were captured already.
    if (matchesAny(ignore, f.path)) {
      ctx.repo.recordIgnored(sessionId, f.path);
      continue;
    }

    // What the file was before this change: its last recorded state, else the session's starting point.
    const lastAfter = last ? ctx.repo.getChangeContents([last.id])[last.id]?.after : undefined;
    let before: Snapshot | null;
    if (lastAfter) before = fromSide(lastAfter, f.path);
    else if (base?.text !== undefined) before = { existed: true, text: base.text, hash: base.hash, skipped: null };
    else if (f.status === "created") before = classify(null, f.path);
    else if (baseline.mode === "git" && !base) before = classify(headBytes(ctx.projectDir, f.path), f.path);
    else before = null; // known to exist, content not kept
    const after = classify(f.status === "deleted" ? null : readFileOrNull(join(ctx.projectDir, f.path)), f.path);

    // Which session ran the shell command is unknowable at turn end. If another session was open when the file
    // last changed, either could have done it: say so instead of presenting a guess as fact.
    const at = modifiedAt(ctx.projectDir, f.path) ?? new Date().toISOString();
    const rivals = opts.attribute ? [] : ctx.repo.concurrentSessions(sessionId, at);

    // From the two sides when the "before" is known: an untracked file changed twice is created once, then modified.
    const operation: ChangeOperation = !after.existed
      ? "delete"
      : before
        ? before.existed ? "modify" : "create"
        : f.status === "created" ? "create" : "modify";
    const contents: ChangeContent | undefined = before ? { before: toSide(before), after: toSide(after) } : undefined;
    recorded.push(
      ctx.repo.recordChange({
        sessionId,
        tool: "Bash-reconciled",
        file: f.path,
        operation,
        patch: patchBetween(f.path, before, after, f.status),
        beforeHash: last?.after_hash ?? before?.hash ?? null,
        afterHash: cur ?? (f.status === "deleted" ? null : sha256("")),
        contents,
        rationale: opts.attribute
          ? "Changed by a shell command (not Edit/Write); recorded right after it ran."
          : "Detected at turn end: changed outside Edit/Write (e.g. via the shell)." +
            (rivals.length ? ` Other open session(s): ${rivals.join(", ")}; the author may be any of them.` : ""),
        attribute: !!opts.attribute,
        authorAmbiguous: rivals.length > 0,
      }),
    );
  }
  return recorded;
}
