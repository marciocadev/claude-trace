import type { GraphPrompt } from "../lib/types";

/** Shows the prompt that originated a node, as the user wrote it. */
export function PromptQuote({ prompt }: { prompt: GraphPrompt | undefined }) {
  if (!prompt) return null;
  return (
    <blockquote className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md border-l-4 border-indigo-300 bg-zinc-100 px-3 py-2 text-xs leading-5 text-zinc-700 dark:border-indigo-500/60 dark:bg-zinc-900 dark:text-zinc-300">
      {prompt.text}
    </blockquote>
  );
}
