import { memo } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { PromptData } from "../../../lib/graph";
import { cx } from "../../../lib/util";

export type PromptFlowNode = Node<PromptData, "prompt">;

/** A prompt the user sent, linked to the requirements it created or changed. One that led to no code stands alone. */
function PromptNode({ data, selected }: NodeProps<PromptFlowNode>) {
  const { info, dimmed } = data;
  const { prompt, created, revised, turnStats } = info;
  const outcome = created.length
    ? `created ${created.join(", ")}`
    : revised.length
      ? `changed ${revised.join(", ")}`
      : info.proposals.some((p) => p.status === "pending")
        ? "proposal waiting for you"
        : "no requirement";
  return (
    <div
      title={prompt.text}
      className={cx(
        "min-h-24 w-62 rounded-xl border-2 border-dashed border-violet-300 bg-violet-50 px-3 py-2 text-violet-950 dark:border-violet-500/50 dark:bg-violet-500/10 dark:text-violet-100",
        selected && "ring-3 ring-indigo-500/40",
        dimmed && "opacity-30",
      )}
    >
      <div className="flex items-center gap-1.5 whitespace-nowrap">
        <span className="font-mono text-xs font-bold text-violet-600 dark:text-violet-300">{prompt.id}</span>
        <span className="rounded-full bg-violet-200/70 px-2 py-0.5 text-[11px] font-medium text-violet-800 dark:bg-violet-400/20 dark:text-violet-200">prompt</span>
      </div>
      <p className="mt-1 line-clamp-3 whitespace-pre-line text-[13px] leading-snug break-words">{prompt.text}</p>
      <p className="mt-1 font-mono text-[11px] break-words text-violet-700/80 dark:text-violet-300/80">
        {outcome}
        {turnStats.changes > 0 && ` · ${turnStats.changes} chg.`}
      </p>
      <Handle type="source" position={Position.Right} className="size-2.5! border-0! bg-violet-400!" />
    </div>
  );
}

export default memo(PromptNode);
