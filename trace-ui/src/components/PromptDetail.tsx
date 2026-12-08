import type { GraphIndex, PromptInfo } from "../lib/graph";
import type { GraphChange } from "../lib/types";
import { timeAgo } from "../lib/util";
import { ChangeCard } from "./DiffView";
import { PromptQuote } from "./PromptQuote";
import { Empty, NodeChip, Section } from "./ui";

interface Props {
  info: PromptInfo;
  index: GraphIndex;
  onSelect: (id: string) => void;
  onOpenViewer: (changes: GraphChange[], changeId: string, title: string) => void;
  onReview: (changeId: string, reviewed: boolean) => Promise<string | null>;
}

/** A prompt the user sent: what it said, the requirements it created or changed, and the code its turn changed. */
export function PromptDetail({ info, index, onSelect, onOpenViewer, onReview }: Props) {
  const { prompt, created, revised, proposals } = info;
  const changes = [...info.turnChanges].reverse();
  const nothing = created.length === 0 && revised.length === 0 && proposals.length === 0;
  return (
    <div className="space-y-4">
      <header className="space-y-1">
        <div className="flex items-center gap-2">
          <span className="font-mono text-sm font-bold text-violet-600 dark:text-violet-300">{prompt.id}</span>
          <span className="rounded-full bg-violet-100 px-2 py-0.5 text-[11px] font-medium text-violet-800 dark:bg-violet-400/15 dark:text-violet-200">prompt</span>
          <span className="ml-auto text-xs text-zinc-500" title={prompt.created_at}>{timeAgo(prompt.created_at)}</span>
        </div>
        <p className="font-mono text-[11px] text-zinc-500 dark:text-zinc-400">session {prompt.session_id}</p>
      </header>
      <PromptQuote prompt={prompt} />

      {nothing && (
        <p className="text-sm text-zinc-600 dark:text-zinc-300">
          No requirement came of this prompt: it asked for no code (an analysis, a question), or Claude answered without proposing any.
        </p>
      )}
      {created.length > 0 && (
        <Section title="Requirements it created">
          <div className="flex flex-wrap gap-1.5">{created.map((id) => <NodeChip key={id} id={id} node={index.nodeById.get(id)} onClick={onSelect} />)}</div>
        </Section>
      )}
      {revised.length > 0 && (
        <Section title="Requirements it changed">
          <div className="flex flex-wrap gap-1.5">{revised.map((id) => <NodeChip key={id} id={id} node={index.nodeById.get(id)} onClick={onSelect} />)}</div>
        </Section>
      )}
      {proposals.length > 0 && (
        <Section title="Proposals">
          <ul className="space-y-0.5 text-xs">
            {proposals.map((p) => (
              <li key={p.id}><span className="font-mono font-semibold">{p.id}</span> · {p.status}</li>
            ))}
          </ul>
        </Section>
      )}
      <Section title={`Code changed during this turn (${changes.length})`}>
        {changes.length === 0 ? (
          <Empty>No file changed while Claude worked on this prompt.</Empty>
        ) : (
          <div className="space-y-2">
            {changes.map((c) => (
              <ChangeCard key={c.id} change={c} onReview={onReview} onOpenEditor={(id) => onOpenViewer(changes, id, `${prompt.id}: changes of the turn`)} />
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}
