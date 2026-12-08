import type { GraphPrompt } from "../lib/types";

/** The prompt's text with the phrase that justified the node (`span`) highlighted, when the span is valid. */
export function PromptText({ text, span }: { text: string; span: [number, number] | null }) {
  const ok = span && span[1] <= text.length && span[0] < span[1];
  if (!ok) return <>{text}</>;
  return (
    <>
      {text.slice(0, span[0])}
      <mark className="rounded bg-amber-200 px-0.5 text-zinc-900 dark:bg-amber-400/30 dark:text-amber-100">{text.slice(span[0], span[1])}</mark>
      {text.slice(span[1])}
    </>
  );
}

/** Shows the prompt that originated a node, highlighting the phrase that justified it. */
export function PromptQuote({ prompt, span }: { prompt: GraphPrompt | undefined; span: [number, number] | null }) {
  if (!prompt) return null;
  return (
    <blockquote className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md border-l-4 border-indigo-300 bg-zinc-100 px-3 py-2 text-xs leading-5 text-zinc-700 dark:border-indigo-500/60 dark:bg-zinc-900 dark:text-zinc-300">
      <PromptText text={prompt.text} span={span} />
    </blockquote>
  );
}
