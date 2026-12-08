import { EMPTY_STATS, type GraphIndex } from "../lib/graph";
import { promptRowLabel, type ListRow, type Sort, type SortKey } from "../lib/filter";
import type { GraphNode } from "../lib/types";
import { cx } from "../lib/util";
import { Empty, StatusBadge } from "./ui";

interface Props {
  index: GraphIndex;
  rows: ListRow[];
  sort: Sort;
  onSort: (s: Sort) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
}

const COLUMNS: { key: SortKey; label: string; className?: string }[] = [
  { key: "id", label: "Id", className: "w-14" },
  { key: "title", label: "Requirement", className: "w-[28%]" },
  { key: "prompt", label: "Prompt" },
  { key: "status", label: "Status", className: "w-28" },
  { key: "changes", label: "Changes", className: "w-20 text-right" },
  { key: "toReview", label: "To review", className: "w-24 text-right" },
  { key: "criteria", label: "Criteria", className: "w-20 text-right" },
];

/**
 * The same nodes as the graph, as a sortable table: good for "what is still pending?". Prompts that created no
 * requirement (an analysis, a change to existing nodes) get a row of their own, so every prompt is listed.
 */
export function NodeTable({ index, rows, sort, onSort, selectedId, onSelect }: Props) {
  if (rows.length === 0) return <div className="p-6"><Empty>No requirement or prompt matches.</Empty></div>;
  const toggle = (key: SortKey) => onSort({ key, dir: sort.key === key && sort.dir === "asc" ? "desc" : "asc" });
  return (
    <div className="h-full overflow-auto">
      <table className="w-full border-collapse text-sm">
        <thead className="sticky top-0 bg-zinc-50 text-left text-[11px] uppercase tracking-wider text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400">
          <tr>
            {COLUMNS.map((c) => (
              <th key={c.key} scope="col" className={cx("px-3 py-2 font-semibold", c.className)} aria-sort={sort.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
                <button type="button" onClick={() => toggle(c.key)} className="uppercase tracking-wider hover:text-zinc-900 dark:hover:text-zinc-100">
                  {c.label}{sort.key === c.key ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            if (row.type === "prompt") return <PromptRow key={row.id} row={row} selected={selectedId === row.id} onSelect={onSelect} />;
            const n = row.node;
            const s = index.statsByNode.get(n.id) ?? EMPTY_STATS;
            const met = n.acceptance.filter((c) => c.met).length;
            return (
              <tr
                key={n.id}
                onClick={() => onSelect(n.id)}
                className={cx("cursor-pointer border-t border-zinc-100 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-800/50", selectedId === n.id && "bg-indigo-50 dark:bg-indigo-500/10")}
                aria-selected={selectedId === n.id}
              >
                <td className="px-3 py-2 font-mono text-xs font-semibold">{n.id}</td>
                <td className="px-3 py-2">{n.title}</td>
                <td className="px-3 py-2 text-xs text-zinc-600 dark:text-zinc-300">
                  <PromptCell index={index} node={n} />
                </td>
                <td className="px-3 py-2"><StatusBadge status={n.status} /></td>
                <td className="px-3 py-2 text-right font-mono text-xs">{s.changes}</td>
                <td className={cx("px-3 py-2 text-right font-mono text-xs", s.changes - s.reviewed > 0 && "font-semibold text-sky-700 dark:text-sky-300")}>{s.changes - s.reviewed}</td>
                <td className="px-3 py-2 text-right font-mono text-xs">{n.acceptance.length ? `${met}/${n.acceptance.length}` : "–"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** A prompt that created no requirement: its id, what came of it, its text and the code its turn changed. */
function PromptRow({ row, selected, onSelect }: { row: Extract<ListRow, { type: "prompt" }>; selected: boolean; onSelect: (id: string) => void }) {
  const { prompt, turnStats } = row.info;
  return (
    <tr
      onClick={() => onSelect(prompt.id)}
      className={cx("cursor-pointer border-t border-zinc-100 bg-violet-50/40 hover:bg-violet-50 dark:border-zinc-800 dark:bg-violet-500/5 dark:hover:bg-violet-500/10", selected && "bg-indigo-50 dark:bg-indigo-500/10")}
      aria-selected={selected}
    >
      <td className="px-3 py-2 font-mono text-xs font-semibold text-violet-700 dark:text-violet-300">{prompt.id}</td>
      <td className="px-3 py-2 text-xs italic text-zinc-500 dark:text-zinc-400">{promptRowLabel(row.info)}</td>
      <td className="px-3 py-2 text-xs text-zinc-600 dark:text-zinc-300">
        <span className="line-clamp-2 whitespace-pre-line leading-5" title={prompt.text}>{prompt.text}</span>
      </td>
      <td className="px-3 py-2">
        <span className="inline-flex items-center rounded-full bg-violet-100 px-2 py-0.5 text-[11px] font-medium text-violet-800 dark:bg-violet-400/15 dark:text-violet-200">prompt</span>
      </td>
      <td className="px-3 py-2 text-right font-mono text-xs">{turnStats.changes}</td>
      <td className={cx("px-3 py-2 text-right font-mono text-xs", turnStats.changes - turnStats.reviewed > 0 && "font-semibold text-sky-700 dark:text-sky-300")}>{turnStats.changes - turnStats.reviewed}</td>
      <td className="px-3 py-2 text-right font-mono text-xs">–</td>
    </tr>
  );
}

/** The request that generated the node: its id, then the text (two lines; hover for all of it). */
function PromptCell({ index, node }: { index: GraphIndex; node: GraphNode }) {
  const prompt = index.promptById.get(node.prompt_id);
  if (!prompt) return <span className="text-zinc-400">–</span>;
  return (
    <div className="flex items-start gap-2" title={prompt.text}>
      <span className="mt-px shrink-0 rounded bg-zinc-100 px-1 font-mono text-[10px] font-semibold text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">{prompt.id}</span>
      <span className="line-clamp-2 whitespace-pre-line leading-5">
        {prompt.text}
      </span>
    </div>
  );
}
