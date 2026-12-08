import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { validateGlob } from "../scope.js";

/** What to do when an edit lands outside the active node's scope. */
export const ScopeMode = z.enum(["warn", "block"]);
export type ScopeMode = z.infer<typeof ScopeMode>;

/** Generated or machine-written files that are noise in "no requirement" (matched by name at any depth). */
export const DEFAULT_IGNORE: readonly string[] = [
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "Cargo.lock", "poetry.lock", "uv.lock", "Pipfile.lock", "Gemfile.lock", "composer.lock", "go.sum", ".DS_Store",
];

/** `block` refuses `done` while criteria are unmet; `warn` allows it and says so. */
export const CriteriaMode = z.enum(["block", "warn"]);
export type CriteriaMode = z.infer<typeof CriteriaMode>;

/** Who may mark acceptance criteria met: the AI too (after checking, with evidence), or only the user. */
export const CriteriaVerifier = z.enum(["ai", "user"]);
export type CriteriaVerifier = z.infer<typeof CriteriaVerifier>;

const ConfigFile = z
  .object({
    scopeMode: ScopeMode.optional(),
    /** When true, a failing PreToolUse hook blocks the tool call instead of letting it through. */
    strict: z.boolean().optional(),
    /** What `node_set_status(done)` does when acceptance criteria are still unmet. */
    criteriaMode: CriteriaMode.optional(),
    /** Who may mark criteria met: "ai" (default; the AI checks them itself) or "user" (only you). */
    criteriaVerifier: CriteriaVerifier.optional(),
    /** Extra globs the Stop reconciliation skips (same dialect as node scopes). */
    ignore: z.array(z.string()).optional(),
    /** Set false to drop the built-in lockfile list and use only `ignore`. */
    ignoreDefaults: z.boolean().optional(),
    /**
     * Seconds graph_create / graph_amend / proposal_wait (and, as a fallback, the Stop hook) keep Claude waiting for the
     * user to decide in the app, per wait. When one wait runs out Claude simply waits again. 0 = never wait.
     */
    waitForApproval: z.number().int().min(0).optional(),
    /**
     * Edits inside the scope of the approved, active node go through without Claude Code asking again: approving in the
     * app is the approval. Set false to keep Claude Code's own edit prompts as well.
     */
    autoAllowEdits: z.boolean().optional(),
  })
  .passthrough();

export interface TraceConfig {
  scopeMode: ScopeMode;
  /** Fail closed: a PreToolUse failure denies the tool call. Default false (fail open). */
  strict: boolean;
  criteriaMode: CriteriaMode;
  criteriaVerifier: CriteriaVerifier;
  /** Effective ignore list: built-in defaults (unless disabled) plus the project's own globs. */
  ignore: string[];
  /** Seconds one approval wait lasts before Claude is told to wait again. 0 = off (Claude stops and you resume it). */
  waitForApproval: number;
  /** Approved, in-scope edits skip Claude Code's own permission prompt. */
  autoAllowEdits: boolean;
}

export const DEFAULT_CONFIG: TraceConfig = { scopeMode: "warn", strict: false, criteriaMode: "block", criteriaVerifier: "ai", ignore: [...DEFAULT_IGNORE], waitForApproval: 1800, autoAllowEdits: true };

/**
 * Project settings from `.trace/config.json`, with `TRACE_SCOPE_MODE` and `TRACE_STRICT` overriding the file.
 * A broken file never blocks work: it falls back to defaults and reports the problem in `warnings`.
 */
export function loadConfig(
  projectDir: string,
  env: NodeJS.ProcessEnv = process.env,
): { config: TraceConfig; warnings: string[] } {
  const warnings: string[] = [];
  const config: TraceConfig = { ...DEFAULT_CONFIG, ignore: [...DEFAULT_IGNORE] };

  const file = join(projectDir, ".trace", "config.json");
  if (existsSync(file)) {
    try {
      const parsed = ConfigFile.safeParse(JSON.parse(readFileSync(file, "utf8")));
      if (parsed.success) {
        if (parsed.data.scopeMode) config.scopeMode = parsed.data.scopeMode;
        if (parsed.data.strict !== undefined) config.strict = parsed.data.strict;
        if (parsed.data.criteriaMode) config.criteriaMode = parsed.data.criteriaMode;
        if (parsed.data.criteriaVerifier) config.criteriaVerifier = parsed.data.criteriaVerifier;
        if (parsed.data.waitForApproval !== undefined) config.waitForApproval = parsed.data.waitForApproval;
        if (parsed.data.autoAllowEdits !== undefined) config.autoAllowEdits = parsed.data.autoAllowEdits;
        const own: string[] = [];
        for (const g of parsed.data.ignore ?? []) {
          const problem = validateGlob(g);
          if (problem) warnings.push(`${file}: ignore "${g}": ${problem}`);
          else own.push(g);
        }
        config.ignore = [...(parsed.data.ignoreDefaults === false ? [] : DEFAULT_IGNORE), ...own];
      } else warnings.push(`${file}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    } catch (e) {
      warnings.push(`${file}: ${(e as Error).message}`);
    }
  }

  if (env["TRACE_STRICT"] !== undefined && env["TRACE_STRICT"] !== "") {
    config.strict = /^(1|true|yes|on)$/i.test(env["TRACE_STRICT"]);
  }

  if (env["TRACE_AUTO_ALLOW_EDITS"] !== undefined && env["TRACE_AUTO_ALLOW_EDITS"] !== "") {
    config.autoAllowEdits = /^(1|true|yes|on)$/i.test(env["TRACE_AUTO_ALLOW_EDITS"]);
  }

  const wait = env["TRACE_APPROVAL_WAIT"];
  if (wait !== undefined && wait !== "") {
    if (/^\d+$/.test(wait)) config.waitForApproval = Number(wait);
    else warnings.push(`TRACE_APPROVAL_WAIT="${wait}" is not a number of seconds`);
  }

  const crit = env["TRACE_CRITERIA_MODE"];
  if (crit) {
    const parsed = CriteriaMode.safeParse(crit);
    if (parsed.success) config.criteriaMode = parsed.data;
    else warnings.push(`TRACE_CRITERIA_MODE="${crit}" is not one of: ${CriteriaMode.options.join(", ")}`);
  }

  const verifier = env["TRACE_CRITERIA_VERIFIER"];
  if (verifier) {
    const parsed = CriteriaVerifier.safeParse(verifier);
    if (parsed.success) config.criteriaVerifier = parsed.data;
    else warnings.push(`TRACE_CRITERIA_VERIFIER="${verifier}" is not one of: ${CriteriaVerifier.options.join(", ")}`);
  }

  const fromEnv = env["TRACE_SCOPE_MODE"];
  if (fromEnv) {
    const parsed = ScopeMode.safeParse(fromEnv);
    if (parsed.success) config.scopeMode = parsed.data;
    else warnings.push(`TRACE_SCOPE_MODE="${fromEnv}" is not one of: ${ScopeMode.options.join(", ")}`);
  }
  return { config, warnings };
}
