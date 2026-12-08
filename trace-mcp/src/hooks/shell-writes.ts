import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

/** A file a shell command would write, and how. `path` is absolute, or null when the command does not say (`> "$f"`). */
export interface ShellWrite {
  path: string | null;
  /** The raw target as written in the command, for messages. */
  target: string;
  how: "redirect" | "tee" | "in-place edit" | "script";
}

const SEPARATORS = /&&|\|\||[;|\n]/;
const INTERPRETERS = /^(?:python[0-9.]*|node|nodejs|deno|bun|ruby|perl|php)$/;
/** Calls that write a file, in the scripting languages an agent reaches for. */
const SCRIPT_WRITES = [
  /\bopen\s*\([^)]*?['"][rbt+]*[wax][bt+]*['"]/, // python open(p, "w"), mode="a"...
  /\.write_(?:text|bytes)\s*\(/, // pathlib
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|outputFileSync)\s*\(/, // node, fs-extra
  /\bDeno\.writeTextFile|Bun\.write\s*\(/,
  /\bFile\.(?:write|open\s*\([^)]*['"][wa])/, // ruby
  /\bfile_put_contents\s*\(/, // php
];

/**
 * The files a shell command would write into, found by reading it (it is not run): output redirections, `tee`,
 * in-place edits (`sed -i`, `perl -i`) and scripts handed to an interpreter (`python - <<EOF`, `node -e`) that call a
 * file-writing API. Best effort by design: it catches how an agent writes code through the shell, not every program
 * that may write a file; whatever slips through is still found afterwards (see `reconcile`).
 */
export function shellWrites(command: string, cwd: string): ShellWrite[] {
  const { text: noHeredocs, bodies } = extractHeredocs(command);
  const { text, strings } = maskQuotes(noHeredocs);
  const unmask = (s: string) => s.replace(/\u0000Q(\d+)\u0000/g, (_, i: string) => strings[Number(i)]!);
  const writes: ShellWrite[] = [];
  let dir = cwd;
  const at = (raw: string, how: ShellWrite["how"]) => {
    const target = unmask(raw);
    writes.push({ path: resolvePath(target, dir), target, how });
  };

  for (const segment of text.split(SEPARATORS)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    const cmdIdx = words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)); // skip VAR=value prefixes
    const cmd = cmdIdx < 0 ? "" : unmask(words[cmdIdx]!).replace(/^.*\//, "");

    if (cmd === "cd" && words[cmdIdx + 1]) {
      const next = resolvePath(unmask(words[cmdIdx + 1]!), dir);
      if (next) dir = next;
      continue;
    }

    // Output redirections: `> f`, `>> f`, `2> f`, `&> f`, `>| f`. Not `2>&1`, `>&2`, nor `>(...)`.
    for (const m of segment.matchAll(/(?:^|[^<>&0-9])(?:[0-9]*|&)(?:>>|>\||>)(?!&|\()\s*([^\s<>&|;()]+)/g)) at(m[1]!, "redirect");

    if (cmd === "tee") {
      for (const w of words.slice(cmdIdx + 1)) if (!w.startsWith("-")) at(w, "tee");
    }

    if ((cmd === "sed" || cmd === "perl") && words.some((w) => /^-(?:[a-zA-Z]*i[a-zA-Z]*|-in-place)(?:=.*)?$/.test(w) && w !== "-e")) {
      // The files are the trailing words that are not options or the script itself.
      const rest = words.slice(cmdIdx + 1);
      const hasExpr = rest.some((w) => w === "-e" || w === "-f" || /^-[a-z]*e$/.test(w));
      let seenScript = hasExpr;
      for (let i = 0; i < rest.length; i++) {
        const w = rest[i]!;
        if (w === "-e" || w === "-f") { i++; continue; }
        if (w.startsWith("-")) continue;
        if (!seenScript) { seenScript = true; continue; }
        at(w, "in-place edit");
      }
    }

    if (INTERPRETERS.test(cmd)) {
      const code = [
        ...[...segment.matchAll(/\u0000H(\d+)\u0000/g)].map((m) => bodies[Number(m[1])]!),
        ...words.slice(cmdIdx + 1).filter((w) => w.includes("\u0000Q")).map(unmask),
      ].join("\n");
      if (SCRIPT_WRITES.some((re) => re.test(code))) {
        // Which file is unknowable in general (`open(p, "w")`): take the literal paths the script names, if any.
        // Every string literal in turn (so one never starts at the closing quote of another), then the path-like ones.
        const literals = [...code.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)]
          .map((m) => m[2]!)
          .filter((s) => s.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(s))
          .filter((s) => !/\s/.test(s) && !/^(?:https?:|[a-z]+:\/\/)/.test(s));
        if (literals.length) for (const l of literals) at(l, "script");
        else writes.push({ path: null, target: "(a file the script opens for writing)", how: "script" });
      }
    }
  }
  return writes;
}

/** Absolute path for a command's target, or null when it depends on the shell (`$VAR`, `$(...)`, globs). */
function resolvePath(target: string, cwd: string): string | null {
  if (/[$`*?[\]{}]/.test(target)) return null;
  if (target === "~" || target.startsWith("~/")) return resolve(homedir(), target.slice(2));
  return isAbsolute(target) ? resolve(target) : resolve(cwd, target);
}

/** Replaces heredoc bodies with placeholders (their text is data, not shell), returning them separately. */
function extractHeredocs(command: string): { text: string; bodies: string[] } {
  const lines = command.split("\n");
  const out: string[] = [];
  const bodies: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    const pending: { delim: string; strip: boolean; idx: number }[] = [];
    line = line.replace(/<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g, (_, dash: string, _q: string, delim: string) => {
      const idx = bodies.push("") - 1;
      pending.push({ delim, strip: dash === "-", idx });
      return `\u0000H${idx}\u0000`;
    });
    out.push(line);
    for (const p of pending) {
      const body: string[] = [];
      while (++i < lines.length) {
        const l = p.strip ? lines[i]!.replace(/^\t+/, "") : lines[i]!;
        if (l === p.delim) break;
        body.push(lines[i]!);
      }
      bodies[p.idx] = body.join("\n");
    }
  }
  return { text: out.join("\n"), bodies };
}

/** Replaces quoted strings with placeholders, so a `>` inside quotes is not taken for a redirection. */
function maskQuotes(text: string): { text: string; strings: string[] } {
  const strings: string[] = [];
  const masked = text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => {
    strings.push(q.slice(1, -1));
    return `\u0000Q${strings.length - 1}\u0000`;
  });
  return { text: masked, strings };
}
