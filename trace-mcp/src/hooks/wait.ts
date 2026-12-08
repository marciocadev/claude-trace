import type { GraphNode } from "../schema.js";
import type { TraceRepo } from "../store/repo.js";

export interface WaitDeps {
  /** Blocks for `ms`. Replaced in tests. */
  sleep: (ms: number) => void;
  now: () => number;
}

export const realDeps: WaitDeps = {
  sleep: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  now: () => Date.now(),
};

/** Longest a Stop hook may wait; the hook's own timeout (see init.ts) must stay above it. */
export const MAX_WAIT_SECONDS = 840;
const POLL_MS = 1000;

/**
 * Fallback for when the tool call that waits for approval (see `awaitProposal`) was interrupted: Claude stopped
 * with a proposal still pending. Keep the Stop hook open until one of this session's proposals is decided, then tell
 * the AI what to do next (a Stop hook that answers `block` makes Claude carry on, with `reason` as its instruction).
 * Returns that instruction, or null if nothing was pending or the wait ran out.
 */
export function waitForDecision(repo: TraceRepo, sessionId: string, seconds: number, deps: WaitDeps = realDeps): string | null {
  // Decided while the AI was still writing its last message (or while nobody waited): tell it now.
  const already = announce(repo, sessionId);
  if (already) return already;
  const pending = repo.pendingProposalsOf(sessionId);
  if (pending.length === 0 || seconds <= 0) return null;
  const deadline = deps.now() + Math.min(seconds, MAX_WAIT_SECONDS) * 1000;
  for (;;) {
    deps.sleep(POLL_MS);
    const next = announce(repo, sessionId);
    if (next) return next;
    if (deps.now() >= deadline) return null;
  }
}

/** The instruction for decisions the AI has not heard of, marked as told; null when there are none. */
export function announce(repo: TraceRepo, sessionId: string): string | null {
  const decided = repo.unannouncedDecisions(sessionId);
  if (decided.length === 0) return null;
  const partial = decided.filter((d) => d.status === "partial");
  const settled = decided.filter((d) => d.status !== "partial");
  const parts: string[] = [];
  if (settled.length) {
    const othersPending = repo.pendingProposalsOf(sessionId).filter((id) => !partial.some((p) => p.id === id)).length;
    parts.push(instruction(repo, sessionId, settled, othersPending));
    repo.markAnnounced(sessionId, settled.map((d) => d.id));
  }
  for (const p of partial) {
    const nodes = repo.unannouncedApprovedNodes(p.id);
    parts.push(partialInstruction(repo, sessionId, p.id, nodes));
    repo.markNodesAnnounced(sessionId, nodes.map((n) => n.id));
  }
  return parts.join("\n\n");
}

export interface AsyncWaitDeps {
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export const realAsyncDeps: AsyncWaitDeps = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

export type ProposalWait =
  | { status: "approved" | "rejected"; proposal_id: string; next: string }
  | { status: "pending"; proposal_id: string; next: string }
  /** The user approved some of the proposal's nodes and has not decided on the rest yet: build those now. */
  | { status: "partial"; proposal_id: string; approved: string[]; next: string }
  | { status: "cancelled"; proposal_id: string; next: string };

/**
 * Keeps a tool call (graph_create, graph_amend, proposal_wait) open until the user decides on `proposalId` in the
 * app, then returns what Claude must do next. Claude never needs the user to type "approve" or "continue": the
 * decision arrives as this call's result. After `seconds` the call returns `pending`, telling Claude to wait again.
 */
export async function awaitProposal(
  repo: TraceRepo,
  proposalId: string,
  sessionId: string,
  seconds: number,
  opts: { signal?: AbortSignal; onTick?: (elapsedMs: number) => void | Promise<void>; deps?: AsyncWaitDeps } = {},
): Promise<ProposalWait> {
  const deps = opts.deps ?? realAsyncDeps;
  const start = deps.now();
  const deadline = start + seconds * 1000;
  for (;;) {
    const status = repo.proposalStatuses([proposalId])[0]?.status;
    if (status === undefined) throw new Error(`Proposal ${proposalId} does not exist`);
    if (status !== "pending") {
      const decided = [{ id: proposalId, status }];
      const others = repo.pendingProposalsOf(sessionId).filter((id) => id !== proposalId).length;
      const next = instruction(repo, sessionId, decided, others);
      if (!repo.isAnnounced(proposalId)) repo.markAnnounced(sessionId, [proposalId]);
      return { status: status === "rejected" ? "rejected" : "approved", proposal_id: proposalId, next };
    }
    // Partly approved: build what the user approved now; the rest is waited for afterwards.
    const ready = repo.unannouncedApprovedNodes(proposalId);
    if (ready.length) {
      const next = partialInstruction(repo, sessionId, proposalId, ready);
      repo.markNodesAnnounced(sessionId, ready.map((n) => n.id));
      return { status: "partial", proposal_id: proposalId, approved: ready.map((n) => n.id), next };
    }
    if (opts.signal?.aborted) {
      return { status: "cancelled", proposal_id: proposalId, next: `The wait for ${proposalId} was interrupted. Do not edit anything; end your turn.` };
    }
    if (seconds <= 0 || deps.now() >= deadline) {
      return {
        status: "pending",
        proposal_id: proposalId,
        next:
          seconds <= 0
            ? `${proposalId} awaits the user's approval in the Claude Trace app. Do not edit anything; end your turn. ` +
              "The decision reaches you by itself when they approve; do not ask them to type anything."
            : `${proposalId} still awaits the user's approval in the Claude Trace app. Call proposal_wait with proposal_id="${proposalId}" ` +
              "right away to keep waiting. Do not edit anything and do not ask the user to approve or type anything here.",
      };
    }
    await deps.sleep(POLL_MS);
    await opts.onTick?.(deps.now() - start);
  }
}

const describeNode = (n: GraphNode) =>
  `${n.id} "${n.title}"${n.scope.length ? ` (scope ${n.scope.join(", ")})` : ""}${n.acceptance.length ? ` [criteria the user kept: ${n.acceptance.map((a) => a.text).join(" | ")}]` : ""}`;

/** How to build approved nodes, shared by a full and a partial approval. */
const buildSteps = (repo: TraceRepo, sessionId: string, what: string) =>
  `Continue now, without waiting for another message: call node_activate with session_id="${sessionId}" for the first ${what} ` +
  "(respecting depends_on), implement it, " +
  (repo.criteriaVerifier === "ai"
    ? "then check each of its acceptance criteria yourself (run the tests or commands that prove it) and record each with criterion_verify and the evidence, fixing the code when one fails, "
    : "") +
  "call node_set_status done when it is finished, and go on to the next.";

/** The user approved only part of `proposalId`: build that part now, then wait for the rest. */
function partialInstruction(repo: TraceRepo, sessionId: string, proposalId: string, approved: GraphNode[]): string {
  const waiting = repo.listNodes({ status: ["proposed"] }).filter((n) => n.proposal_id === proposalId);
  return [
    `The user approved part of ${proposalId} in the Claude Trace app: ${approved.map(describeNode).join("; ")}.`,
    waiting.length
      ? `The rest of ${proposalId} (${waiting.map((n) => `${n.id} "${n.title}"`).join("; ")}) still awaits their decision: do not implement it and do not touch what it covers.`
      : `The rest of ${proposalId} still awaits their decision: do not implement it.`,
    buildSteps(repo, sessionId, "approved node"),
    `When those are done, call proposal_wait with proposal_id="${proposalId}" to wait for the rest. Never ask the user to type anything.`,
  ].join(" ");
}

function instruction(
  repo: TraceRepo,
  sessionId: string,
  decided: { id: string; status: string }[],
  stillPending: number,
): string {
  const parts: string[] = ["The user has decided on your proposal(s) in the Claude Trace app."];
  const approved = decided.filter((d) => d.status !== "rejected");
  const rejected = decided.filter((d) => d.status === "rejected");
  for (const p of approved) {
    const nodes = repo.listNodes({ status: ["approved"] }).filter((n) => n.proposal_id === p.id);
    const earlier = repo.listNodes().some((n) => n.proposal_id === p.id && n.status !== "approved" && n.status !== "rejected" && n.status !== "proposed");
    parts.push(
      `Approved ${p.id}: ` +
        (nodes.length
          ? nodes.map(describeNode).join("; ")
          : earlier
            ? "nothing left to build beyond the part approved earlier"
            : "no new nodes (its amendments were applied)") +
        ".",
    );
  }
  for (const p of rejected) parts.push(`Rejected ${p.id}: do not implement it. Ask the user what to change.`);
  if (approved.length) parts.push(buildSteps(repo, sessionId, "approved node that is not done yet"));
  if (stillPending > 0) parts.push(`${stillPending} other proposal(s) still await approval; do not touch what they cover.`);
  return parts.join(" ");
}
