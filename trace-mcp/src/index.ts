#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ensureEnabled } from "./enable.js";
import { readSessionPointer } from "./session-pointer.js";
import { loadConfig } from "./store/config.js";
import { openDb } from "./store/db.js";
import { resolveProject } from "./store/project.js";
import { TraceRepo } from "./store/repo.js";
import { createServer } from "./server.js";

// stdout is the MCP channel: log to stderr only.
let loc = resolveProject();
let config = loadConfig(loc.projectDir).config;

// Installed as a plugin, this file is <plugin>/dist/server.mjs. If Claude Code ever starts the server in the plugin's
// folder, that folder must not be taken for the project.
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isPluginRoot = (dir: string) => resolve(dir) === pluginRoot && existsSync(resolve(pluginRoot, "dist", "server.mjs"));
/** Set while the client is asked for its workspace roots; a tool call meanwhile fails with a retry message. */
let locating = false;

for (const w of loadConfig(loc.projectDir).warnings) console.error(`claude-trace: ignoring bad config: ${w}`);

function setProject(dir: string, how: string): void {
  loc = resolveProject({ dir });
  const loaded = loadConfig(loc.projectDir);
  config = loaded.config;
  for (const w of loaded.warnings) console.error(`claude-trace: ignoring bad config: ${w}`);
  console.error(`claude-trace: project ${loc.projectDir} (${how})`);
}

/** A server still without its project (in the plugin folder) takes it from the session Claude names. */
function locate(sessionId: string): void {
  if (opened || !isPluginRoot(loc.projectDir)) return;
  const dir = readSessionPointer(sessionId);
  if (dir && !isPluginRoot(dir) && existsSync(dir)) setProject(dir, `from session ${sessionId}`);
}

// The database is opened on first use, not at startup: as a plugin this server runs in every project, and
// merely starting it must not create `.trace/` in the ones nobody asked to trace. The first tool call does.
let opened: TraceRepo | null = null;
const open = (): TraceRepo => {
  if (!opened) {
    if (locating) throw new Error("claude-trace is still asking Claude Code which folder is the project; retry the call");
    if (isPluginRoot(loc.projectDir)) {
      throw new Error(
        'claude-trace does not know this session\'s project yet. Call again with session_id set to the id announced at session start ("trace session_id: <id>"). ' +
          'If there was none, tracing is not on in this project: run /claude-trace:on, or set TRACE_PROJECT_DIR for the MCP server.',
      );
    }
    if (ensureEnabled(loc.projectDir)) console.error(`claude-trace: tracing enabled in ${loc.projectDir}`);
    opened = new TraceRepo(openDb(loc.dbPath), { projectId: loc.projectId, criteriaMode: config.criteriaMode, criteriaVerifier: config.criteriaVerifier });
  }
  return opened;
};

const repo = new Proxy({} as TraceRepo, {
  get: (_t, prop) => {
    // `repo.method(args)` reads the method before evaluating args, and args may locate the project (resolve →
    // locate): open on the call, not on the read.
    const method = (TraceRepo.prototype as unknown as Record<PropertyKey, unknown>)[prop];
    if (typeof method === "function") return (...a: unknown[]) => (method as (...x: unknown[]) => unknown).apply(open(), a);
    const r = open();
    const v = Reflect.get(r, prop, r) as unknown;
    return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(r) : v;
  },
});
const server = createServer(repo, {
  criteriaVerifier: config.criteriaVerifier,
  approvalWaitSeconds: () => config.waitForApproval,
  locate,
});

/** The first file:// workspace root the client declares, or null. */
async function workspaceRoot(): Promise<string | null> {
  if (!server.server.getClientCapabilities()?.roots) return null;
  const { roots } = await server.server.listRoots(undefined, { timeout: 5000 });
  const first = roots.find((r) => r.uri.startsWith("file://"));
  return first ? fileURLToPath(first.uri) : null;
}

server.server.oninitialized = () => {
  if (!isPluginRoot(loc.projectDir)) return;
  locating = true;
  workspaceRoot()
    .then((dir) => {
      if (dir && !isPluginRoot(dir)) setProject(dir, "from the client's workspace roots");
    })
    .catch((e: unknown) => console.error(`claude-trace: could not read the client's workspace roots: ${(e as Error).message}`))
    .finally(() => {
      locating = false;
    });
};
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
await server.connect(new StdioServerTransport());
console.error(`claude-trace ready (db: ${loc.dbPath})`);
