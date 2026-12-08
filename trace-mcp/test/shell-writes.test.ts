import { describe, expect, it } from "vitest";
import { shellWrites } from "../src/hooks/shell-writes.js";

const P = "/proj";
const targets = (cmd: string, cwd = P) => shellWrites(cmd, cwd).map((w) => [w.path, w.how]);

describe("shellWrites", () => {
  it("finds redirections, resolving them against cwd and any `cd` before them", () => {
    expect(targets("cat > lib/stack.ts <<'EOF'\nconst a = b > c;\nEOF")).toEqual([["/proj/lib/stack.ts", "redirect"]]);
    expect(targets("cd /proj/sub && echo hi >> notes.md")).toEqual([["/proj/sub/notes.md", "redirect"]]);
    expect(targets("npm test 2> /tmp/err.log")).toEqual([["/tmp/err.log", "redirect"]]);
    expect(targets('printf "%s" x > "out file.txt"')).toEqual([["/proj/out file.txt", "redirect"]]);
  });

  it("ignores what only looks like a redirection", () => {
    expect(targets("npm run build 2>&1 | tail -5; echo done >&2")).toEqual([]);
    expect(targets('echo "a > b" && grep -c ">" file.txt')).toEqual([]);
    expect(targets("diff <(sort a) <(sort b)")).toEqual([]);
    expect(targets("cat <<'EOF'\nx > y\nEOF")).toEqual([]); // the heredoc body is data
  });

  it("finds tee and in-place edits", () => {
    expect(targets("echo x | tee -a log.txt")).toEqual([["/proj/log.txt", "tee"]]);
    expect(targets("sed -i 's/a/b/' src/a.ts src/b.ts")).toEqual([["/proj/src/a.ts", "in-place edit"], ["/proj/src/b.ts", "in-place edit"]]);
    expect(targets("sed -i -e 's/a/b/' src/a.ts")).toEqual([["/proj/src/a.ts", "in-place edit"]]);
    expect(targets("sed -n '1,5p' src/a.ts")).toEqual([]); // not in place: only reads
  });

  it("finds scripts that write files, by the paths they name", () => {
    const py = "python3 - <<'EOF'\np='test/stack.test.ts'\ns=open(p).read()\nopen(p,'w').write(s)\nEOF";
    expect(targets(py)).toEqual([["/proj/test/stack.test.ts", "script"]]);
    expect(targets(`node -e "require('fs').writeFileSync('/tmp/x.json', '{}')"`)).toEqual([["/tmp/x.json", "script"]]);
    expect(targets("python3 - <<'EOF'\nimport sys\nopen(sys.argv[1], 'w')\nEOF")).toEqual([[null, "script"]]); // where is unknowable
    expect(targets("python3 - <<'EOF'\nprint(open('a.txt').read())\nEOF")).toEqual([]); // reading is fine
  });

  it("cannot tell where a variable points", () => {
    expect(targets('echo x > "$OUT"')).toEqual([[null, "redirect"]]);
  });
});
