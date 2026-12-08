import { useCallback, useEffect, useRef, useState } from "react";
import { api, BridgeError } from "../lib/tauri";
import { emptyGraph } from "../lib/graph";
import type { ExportedGraph } from "../lib/types";
import { basename, errorMessage } from "../lib/util";

/**
 * Loads the graph of `project` and keeps it fresh: refetches whenever the Rust watcher reports a DB change, and
 * starts over (nothing of the previous project kept) whenever the project changes. A folder that is not traced yet
 * shows an empty graph (`traced: false`) until `.trace/graph.db` appears.
 */
export function useTraceGraph(project: string | null) {
  const [graph, setGraph] = useState<ExportedGraph | null>(null);
  const [traced, setTraced] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const ticket = ++latest.current;
    try {
      const g = await api.exportGraph();
      if (ticket === latest.current) {
        setGraph(g);
        setTraced(true);
        setError(null);
      }
    } catch (e) {
      if (ticket !== latest.current) return;
      if (e instanceof BridgeError && e.code === "not_traced") {
        setGraph(emptyGraph(basename(project ?? "")));
        setTraced(false);
        setError(null);
      } else setError(errorMessage(e));
    }
  }, [project]);

  useEffect(() => {
    // A new project: drop the old graph at once, so its canvas never shows under the new project's name.
    latest.current++;
    setGraph(null);
    setTraced(true);
    setError(null);
    if (project !== null) void refresh();
  }, [project, refresh]);

  // StrictMode-safe subscription: `listen` is async, so honour cleanup that runs before it resolves.
  useEffect(() => {
    if (project === null) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    api
      .onChanged(() => {
        clearTimeout(timer);
        timer = setTimeout(() => void refresh(), 150);
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
    return () => {
      cancelled = true;
      unlisten?.();
      clearTimeout(timer);
    };
  }, [project, refresh]);

  /** Mutations return the fresh graph; adopt it immediately instead of waiting for the watcher. */
  const adopt = useCallback((g: ExportedGraph) => {
    latest.current++;
    setGraph(g);
    setTraced(true);
    setError(null);
  }, []);

  return { graph, traced, error, refresh, adopt };
}
