import { EMPTY_STATS, type GraphIndex, type NodeStats, type PromptInfo } from "./graph";
import { STATUS } from "./status";
import type { GraphNode, NodeStatus } from "./types";

export type NodeKind = GraphNode["kind"];

export interface NodeFilter {
  /** Space-separated terms; every term must match the id, title, description, the prompt that generated it or a file it touched. */
  query: string;
  status: NodeStatus | "";
  kind: NodeKind | "";
  /** A session that worked on the node (edited it or has it active). */
  session: string;
  /** Only nodes with diffs you have not reviewed. */
  pendingReview: boolean;
  /** Only nodes that generated no code. */
  noChanges: boolean;
}

export const EMPTY_FILTER: NodeFilter = { query: "", status: "", kind: "", session: "", pendingReview: false, noChanges: false };

export const isFilterActive = (f: NodeFilter): boolean =>
  f.query.trim() !== "" || f.status !== "" || f.kind !== "" || f.session !== "" || f.pendingReview || f.noChanges;

const terms = (q: string): string[] => q.toLowerCase().split(/\s+/).filter(Boolean);

const statsOf = (idx: GraphIndex, id: string): NodeStats => idx.statsByNode.get(id) ?? EMPTY_STATS;

const NONE: ReadonlySet<string> = new Set();
const sessionsOf = (idx: GraphIndex, nodeId: string): ReadonlySet<string> => idx.workedByNode.get(nodeId) ?? NONE;

export function matchNode(idx: GraphIndex, node: GraphNode, f: NodeFilter): boolean {
  const stats = statsOf(idx, node.id);
  if (f.status && node.status !== f.status) return false;
  if (f.kind && node.kind !== f.kind) return false;
  if (f.session && !sessionsOf(idx, node.id).has(f.session)) return false;
  if (f.pendingReview && stats.changes === stats.reviewed) return false;
  if (f.noChanges && stats.changes !== 0) return false;
  const ts = terms(f.query);
  if (ts.length === 0) return true;
  const files = (idx.changesByNode.get(node.id) ?? []).map((c) => c.file);
  const prompt = idx.promptById.get(node.prompt_id)?.text ?? "";
  const haystack = [node.id, node.title, node.description, prompt, ...files].join("\n").toLowerCase();
  return ts.every((t) => haystack.includes(t));
}

/** The "no requirement" bucket only answers queries about files, sessions and review: it has no status or kind. */
export function matchOrphans(idx: GraphIndex, f: NodeFilter): boolean {
  if (f.status || f.kind || f.noChanges) return false;
  const stats = idx.orphanStats;
  if (f.pendingReview && stats.changes === stats.reviewed) return false;
  if (f.session && !idx.orphanChanges.some((c) => c.session_id === f.session)) return false;
  const ts = terms(f.query);
  if (ts.length === 0) return true;
  const haystack = ["no requirement", ...idx.orphanChanges.map((c) => c.file)].join("\n").toLowerCase();
  return ts.every((t) => haystack.includes(t));
}

/** Ids of the nodes that pass the filter, or null when no filter is set (so callers can skip dimming). */
export function matchingIds(idx: GraphIndex, f: NodeFilter): Set<string> | null {
  if (!isFilterActive(f)) return null;
  return new Set(idx.graph.nodes.filter((n) => matchNode(idx, n, f)).map((n) => n.id));
}

export type SortKey = "id" | "title" | "prompt" | "status" | "changes" | "toReview" | "criteria";
export interface Sort {
  key: SortKey;
  dir: "asc" | "desc";
}

const STATUS_ORDER: NodeStatus[] = ["proposed", "approved", "in_progress", "done", "dropped", "superseded", "rejected"];
const idNum = (id: string): number => Number(id.replace(/\D/g, "")) || 0;

export function sortNodes(idx: GraphIndex, nodes: GraphNode[], sort: Sort): GraphNode[] {
  const value = (n: GraphNode): number | string => {
    const s = statsOf(idx, n.id);
    switch (sort.key) {
      case "id": return idNum(n.id);
      case "title": return n.title.toLowerCase();
      case "prompt": return idNum(n.prompt_id); // groups the requirements of one request, in the order they were asked
      case "status": return STATUS_ORDER.indexOf(n.status);
      case "changes": return s.changes;
      case "toReview": return s.changes - s.reviewed;
      case "criteria": return n.acceptance.length === 0 ? -1 : n.acceptance.filter((c) => c.met).length / n.acceptance.length;
    }
  };
  const sign = sort.dir === "asc" ? 1 : -1;
  return [...nodes].sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    const c = typeof x === "string" ? x.localeCompare(y as string) : x - (y as number);
    return c !== 0 ? sign * c : idNum(a.id) - idNum(b.id); // ties keep the creation order
  });
}

/** Nodes shown in the list: filtered, hiding dropped/rejected/superseded unless asked for (or filtered by status). */
export function listNodes(idx: GraphIndex, f: NodeFilter, sort: Sort, showInactive: boolean): GraphNode[] {
  const base = idx.graph.nodes.filter((n) => (showInactive || f.status !== "" || !STATUS[n.status].inactive) && matchNode(idx, n, f));
  return sortNodes(idx, base, sort);
}

// ------------------------------------------------------------------ prompts

/**
 * A prompt has no status or kind: those filters leave it out. It matches a session by who sent it, "to review" and
 * "no changes" by the code changed during its turn, and the search by its text, the nodes it led to and those files.
 */
export function matchPrompt(info: PromptInfo, f: NodeFilter): boolean {
  if (f.status || f.kind) return false;
  if (f.session && info.prompt.session_id !== f.session) return false;
  if (f.pendingReview && info.turnStats.changes === info.turnStats.reviewed) return false;
  if (f.noChanges && info.turnStats.changes !== 0) return false;
  const ts = terms(f.query);
  if (ts.length === 0) return true;
  const haystack = [info.prompt.id, info.prompt.text, ...info.created, ...info.revised, ...info.turnChanges.map((c) => c.file)].join("\n").toLowerCase();
  return ts.every((t) => haystack.includes(t));
}

/** Ids of the prompts that pass the filter, or null when no filter is set. */
export function matchingPromptIds(idx: GraphIndex, f: NodeFilter): Set<string> | null {
  if (!isFilterActive(f)) return null;
  return new Set(idx.prompts.filter((p) => matchPrompt(p, f)).map((p) => p.prompt.id));
}

/** A row of the List view: a requirement, or a prompt that created none (an analysis, a question, a change to existing nodes). */
export type ListRow = { type: "node"; id: string; node: GraphNode } | { type: "prompt"; id: string; info: PromptInfo };

/** What the List view shows in the Requirement column for a prompt that created no node. */
export function promptRowLabel(info: PromptInfo): string {
  if (info.revised.length) return `No new requirement · changed ${info.revised.join(", ")}`;
  if (info.proposals.some((p) => p.status === "pending")) return "Waiting for your approval";
  return "No requirement (no code requested)";
}

const time = (iso: string): number => Date.parse(iso) || 0;

/**
 * Requirements and the prompts that created none, sorted together. By id the list is in the order things happened
 * (a requirement's id follows its creation), so a prompt appears where it was sent; by prompt, each prompt comes just
 * before its requirements.
 */
export function listRows(idx: GraphIndex, f: NodeFilter, sort: Sort, showInactive: boolean): ListRow[] {
  const nodes: ListRow[] = listNodes(idx, f, sort, showInactive).map((node) => ({ type: "node", id: node.id, node }));
  const prompts: ListRow[] = idx.prompts
    .filter((p) => p.created.length === 0 && matchPrompt(p, f))
    .map((info) => ({ type: "prompt", id: info.prompt.id, info }));
  if (!prompts.length) return nodes;
  const value = (r: ListRow): number | string => {
    if (r.type === "node") {
      const n = r.node;
      const s = statsOf(idx, n.id);
      switch (sort.key) {
        case "id": return time(n.created_at);
        case "title": return n.title.toLowerCase();
        case "prompt": return idNum(n.prompt_id);
        case "status": return STATUS_ORDER.indexOf(n.status);
        case "changes": return s.changes;
        case "toReview": return s.changes - s.reviewed;
        case "criteria": return n.acceptance.length === 0 ? -1 : n.acceptance.filter((c) => c.met).length / n.acceptance.length;
      }
    }
    const { prompt, turnStats } = r.info;
    switch (sort.key) {
      case "id": return time(prompt.created_at);
      case "title": return promptRowLabel(r.info).toLowerCase();
      case "prompt": return idNum(prompt.id);
      case "status": return -1;
      case "changes": return turnStats.changes;
      case "toReview": return turnStats.changes - turnStats.reviewed;
      case "criteria": return -1;
    }
  };
  const sign = sort.dir === "asc" ? 1 : -1;
  // Nodes keep the order listNodes gave them among themselves; prompts are slotted in where they belong.
  const rank = new Map(nodes.map((r, i) => [r.id, i]));
  return [...nodes, ...prompts].sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    const c = typeof x === "string" ? x.localeCompare(y as string) : x - (y as number);
    if (c !== 0) return sign * c;
    if (a.type !== b.type) return a.type === "prompt" ? -1 : 1; // a prompt before what it led to
    if (a.type === "node") return rank.get(a.id)! - rank.get(b.id)!;
    return idNum(a.id) - idNum(b.id);
  });
}

/** "/" or Ctrl/Cmd+K focuses the search, unless the user is already typing somewhere. */
export function isSearchShortcut(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }, typing: boolean): boolean {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") return true;
  return !typing && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === "/";
}
