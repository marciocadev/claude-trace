import { describe, expect, it } from "vitest";
import { EMPTY_FILTER, listRows, matchingPromptIds, type Sort } from "./filter";
import { buildFlow, indexGraph, isPromptId } from "./graph";
import type { ExportedGraph, GraphChange, GraphNode } from "./types";

const T = (m: number) => new Date(Date.UTC(2026, 11, 6, 10, m)).toISOString();
const node = (id: string, title: string, status: GraphNode["status"], over: Partial<GraphNode> = {}): GraphNode => ({
  id, title, description: "", kind: "explicit", status, depends_on: [], acceptance: [], scope: [],
  prompt_id: "P1", proposal_id: "PR1", prompt_span: null, superseded_by: null, created_at: T(1), updated_at: T(1), ...over,
});
const change = (id: string, node_id: string | null, file: string, ts: string, over: Partial<GraphChange> = {}): GraphChange => ({
  id, node_id, attribution: node_id ? "active" : "unattributed", session_id: "A", tool: "Edit", file, operation: "modify",
  patch: "@@ -1 +1 @@\n-a\n+b\n", before_hash: null, after_hash: null, tool_use_id: null, rationale: null, ts, has_content: true,
  content_skipped: null, out_of_scope: false, reviewed_at: null, commit_sha: null, author_ambiguous: false, ...over,
});

// P1 builds an HttpApi (R1); P2 asks to analyse it (no code); P3 replaces it with a RestApi (R2, supersedes R1);
// P4 only renames R2 (a revision, no new node).
const graph: ExportedGraph = {
  schema_version: 1, project_id: "p", exported_at: T(30), hook_errors: [], active_nodes: {}, events: [], sessions: [],
  prompts: [
    { id: "P1", text: "create an API Gateway", session_id: "A", created_at: T(0), source: "hook" },
    { id: "P2", text: "analyse the stack", session_id: "A", created_at: T(5), source: "hook" },
    { id: "P3", text: "use a RestApi instead", session_id: "A", created_at: T(10), source: "hook" },
    { id: "P4", text: "rename it", session_id: "A", created_at: T(20), source: "hook" },
  ],
  proposals: [
    { id: "PR1", prompt_id: "P1", status: "approved", created_at: T(1), decided_at: T(1) },
    { id: "PR2", prompt_id: "P3", status: "approved", created_at: T(11), decided_at: T(11) },
    { id: "PR3", prompt_id: "P4", status: "approved", created_at: T(21), decided_at: T(21) },
  ],
  revisions: [
    { id: "V1", node_id: "R1", proposal_id: "PR2", action: "drop", title: null, description: null, depends_on: null, acceptance: null, scope: null, reason: "replaced", superseded_by: "R2", state: "applied", created_at: T(11) },
    { id: "V2", node_id: "R2", proposal_id: "PR3", action: "update", title: "RestApi v2", description: null, depends_on: null, acceptance: null, scope: null, reason: null, superseded_by: null, state: "applied", created_at: T(21) },
  ],
  nodes: [
    node("R1", "HttpApi", "superseded", { superseded_by: "R2" }),
    node("R2", "Replace the HttpApi with a RestApi", "done", { prompt_id: "P3", proposal_id: "PR2", depends_on: ["R1"], created_at: T(11) }),
  ],
  changes: [
    change("C1", "R1", "lib/api.ts", T(2)),
    change("C2", null, "notes.md", T(6)), // during the analysis turn
    change("C3", "R2", "lib/api.ts", T(12)),
  ],
};
const idx = indexGraph(graph);
const asc = (key: Sort["key"]): Sort => ({ key, dir: "asc" });

describe("prompt index", () => {
  it("knows what each prompt created, changed, and the code of its turn", () => {
    const by = (id: string) => idx.promptInfoById.get(id)!;
    expect(by("P1")).toMatchObject({ created: ["R1"], revised: [] });
    expect(by("P1").turnChanges.map((c) => c.id)).toEqual(["C1"]);
    expect(by("P2")).toMatchObject({ created: [], revised: [], proposals: [] });
    expect(by("P2").turnChanges.map((c) => c.id)).toEqual(["C2"]);
    expect(by("P3")).toMatchObject({ created: ["R2"], revised: ["R1"] });
    expect(by("P4")).toMatchObject({ created: [], revised: ["R2"] });
    expect(isPromptId("P4")).toBe(true);
    expect(isPromptId("PR4")).toBe(false);
  });
});

describe("prompts in the graph", () => {
  it("are nodes linked to what they created or changed, also when they led to no code", () => {
    const flow = buildFlow(idx, { showInactive: true, selectedId: null, showPrompts: true });
    expect(flow.nodes.filter((n) => n.type === "prompt").map((n) => n.id)).toEqual(["P1", "P2", "P3", "P4"]);
    const e = (kind: string) => flow.edges.filter((x) => x.kind === kind).map((x) => `${x.source}->${x.target}`).sort();
    expect(e("prompt")).toEqual(["P1->R1", "P3->R2"]);
    expect(e("revises")).toEqual(["P3->R1", "P4->R2"]);
  });

  it("are left out unless asked for, and skip links to hidden nodes", () => {
    expect(buildFlow(idx, { showInactive: true, selectedId: null }).nodes.some((n) => n.type === "prompt")).toBe(false);
    const flow = buildFlow(idx, { showInactive: false, selectedId: null, showPrompts: true });
    expect(flow.edges.some((x) => x.target === "R1")).toBe(false); // R1 is superseded, hidden
  });
});

describe("prompts in the list", () => {
  it("lists the prompts that created no requirement, where they happened", () => {
    expect(listRows(idx, EMPTY_FILTER, asc("id"), false).map((r) => r.id)).toEqual(["P2", "R2", "P4"]);
    expect(listRows(idx, EMPTY_FILTER, asc("id"), true).map((r) => r.id)).toEqual(["R1", "P2", "R2", "P4"]);
    expect(listRows(idx, EMPTY_FILTER, asc("prompt"), true).map((r) => r.id)).toEqual(["R1", "P2", "R2", "P4"]);
  });

  it("filters prompts by text, session and changes; status and kind leave them out", () => {
    expect(listRows(idx, { ...EMPTY_FILTER, query: "analyse" }, asc("id"), false).map((r) => r.id)).toEqual(["P2"]);
    expect(listRows(idx, { ...EMPTY_FILTER, status: "done" }, asc("id"), false).map((r) => r.id)).toEqual(["R2"]);
    expect(listRows(idx, { ...EMPTY_FILTER, noChanges: true }, asc("id"), false).map((r) => r.id)).toEqual(["P4"]);
    expect(listRows(idx, { ...EMPTY_FILTER, session: "B" }, asc("id"), false)).toEqual([]);
    expect([...(matchingPromptIds(idx, { ...EMPTY_FILTER, query: "notes.md" }) ?? [])]).toEqual(["P2"]);
  });
});
