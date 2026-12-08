import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TraceRepo } from "./store/repo.js";
import { registerTools, type ToolOptions } from "./tools/index.js";

/**
 * `criteriaVerifier` is passed in, not read from `repo`: as a plugin the repo is opened lazily, and reading it while
 * registering tools would turn tracing on in every project the server merely starts in.
 */
export function createServer(repo: TraceRepo, opts: ToolOptions = {}): McpServer {
  const server = new McpServer(
    { name: "claude-trace", version: "0.4.2" },
    {
      instructions:
        "Requirement traceability for Claude Code. Use these tools only in a project that is traced (it has a .trace folder, and the " +
        "session start message says so) or when the user asks you to trace their work: the first call then turns tracing on. In a " +
        "traced project, propose requirements with graph_create BEFORE editing; the call waits until the user approves in the " +
        "Claude Trace app and then tells you to build. You cannot approve, and you never ask the user to type an approval.",
    },
  );
  registerTools(server, repo, opts);
  return server;
}
