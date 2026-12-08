#!/usr/bin/env node
// One version for the whole project, kept in every file that carries it.
//   node scripts/bump-version.mjs patch|minor|major     -> prints the new version
//   node scripts/bump-version.mjs --set 1.2.3
//   node scripts/bump-version.mjs --current      -> prints the version as it is (no change)
//   node scripts/bump-version.mjs --check        -> fails if any file disagrees with plugin.json
// The plugin manifest is the source of truth: Claude Code refetches the plugin only when it changes.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const P = (...p) => join(root, ...p);
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

const current = JSON.parse(readFileSync(P("plugin", ".claude-plugin", "plugin.json"), "utf8")).version;
const [, maj, min, pat] = SEMVER.exec(current)?.map(Number) ?? (() => { throw new Error(`bad version in plugin.json: ${current}`); })();

const [arg, value] = process.argv.slice(2);

/** Every place that carries the version, as [file, regex whose group 2 is the version, label]. */
const jsonAt = /^\s*"version":\s*"([^"]*)"/m;
const carriers = [
  ["plugin/.claude-plugin/plugin.json", jsonAt],
  ["plugin/.bundle-hash.json", jsonAt],
  ["trace-mcp/package.json", jsonAt],
  ["trace-ui/package.json", jsonAt],
  ["trace-ui/src-tauri/tauri.conf.json", jsonAt],
  ["trace-ui/src-tauri/Cargo.toml", /^version = "([^"]*)"/m],
  ["trace-ui/src-tauri/Cargo.lock", /name = "trace-ui"\nversion = "([^"]*)"/],
  ["trace-mcp/package-lock.json", jsonAt],
  ["trace-ui/package-lock.json", jsonAt],
  ["trace-mcp/src/server.ts", /name: "claude-trace", version: "([^"]*)"/],
];

if (arg === "--current") {
  console.log(current);
  process.exit(0);
}
if (arg === "--check") {
  const wrong = carriers
    .map(([file, re]) => [file, re.exec(readFileSync(P(file), "utf8"))?.[1]])
    .filter(([, v]) => v !== current);
  for (const [file, v] of wrong) console.error(`${file}: ${v ?? "no version found"} (plugin.json says ${current})`);
  if (wrong.length) process.exit(1);
  console.log(current);
  process.exit(0);
}

let next;
if (arg === "--set" && SEMVER.test(value ?? "")) next = value;
else if (arg === "major") next = `${maj + 1}.0.0`;
else if (arg === "minor") next = `${maj}.${min + 1}.0`;
else if (arg === "patch") next = `${maj}.${min}.${pat + 1}`;
else {
  console.error("usage: bump-version.mjs patch|minor|major | --set X.Y.Z | --current | --check");
  process.exit(2);
}

/** Replaces the first match of `re` (its group 1 is kept) in `file`; fails loudly if the file moved on. */
function put(file, re, label = file) {
  const text = readFileSync(P(file), "utf8");
  if (!re.test(text)) throw new Error(`version not found in ${label}`);
  writeFileSync(P(file), text.replace(re, (_m, head) => `${head}${next}"`));
}

const jsonVersion = /^(\s*"version":\s*")[^"]*"/m;
put("plugin/.claude-plugin/plugin.json", jsonVersion);
put("plugin/.bundle-hash.json", jsonVersion); // the bundle is unchanged; only its stamp follows the version
put("trace-mcp/package.json", jsonVersion);
put("trace-ui/package.json", jsonVersion);
put("trace-ui/src-tauri/tauri.conf.json", jsonVersion);
put("trace-mcp/src/server.ts", /(name: "claude-trace", version: ")[^"]*"/, "server.ts (MCP server version)");
put("trace-ui/src-tauri/Cargo.toml", /^(version = ")[^"]*"/m);
put("trace-ui/src-tauri/Cargo.lock", /(name = "trace-ui"\nversion = ")[^"]*"/, "Cargo.lock (trace-ui entry)");
for (const lock of ["trace-mcp/package-lock.json", "trace-ui/package-lock.json"]) {
  // npm lockfiles repeat the version at the top and in packages[""]
  const text = readFileSync(P(lock), "utf8");
  const json = JSON.parse(text);
  json.version = next;
  if (json.packages?.[""]) json.packages[""].version = next;
  writeFileSync(P(lock), JSON.stringify(json, null, 2) + "\n");
}
console.log(next);
