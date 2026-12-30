import { Effect } from "effect";
import type { Git } from "./inert-git.ts";

const unverified = "unverified" as const;

/** A successful checkout must not fail if private Git output exceeds the runner's capture limit. */
export const inspectCheckoutFilters = Effect.fnUntraced(
  function* (git: Git, config: ReadonlyMap<string, string>) {
    const enabled = new Set<string>();
    for (const [key, value] of config) {
      if (/^filter\..+\.(?:process|smudge)$/u.test(key) && value !== "") enabled.add(key);
    }
    if (enabled.size === 0) return;
    const entries = yield* git.run(["ls-files", "--stage", "-z"]);
    if (entries.exitCode !== 0) return unverified;
    if (entries.stdout === "") return;
    if (!entries.stdout.endsWith("\0") || entries.stdout.includes("\uFFFD")) return unverified;
    const paths: string[] = [];
    for (const entry of entries.stdout.slice(0, -1).split("\0")) {
      if (entry.startsWith("120000 ") || entry.startsWith("160000 ")) continue;
      const tab = entry.indexOf("\t");
      if (!entry.startsWith("100") || tab < 0 || tab === entry.length - 1) return unverified;
      paths.push(entry.slice(tab + 1));
    }
    if (paths.length === 0) return;
    const attributes = yield* git.run(["check-attr", "--cached", "-z", "--stdin", "filter"], {
      stdin: `${paths.join("\0")}\0`,
    });
    if (attributes.exitCode !== 0) return unverified;
    const fields = attributes.stdout.split("\0");
    if (fields.pop() !== "" || fields.length !== paths.length * 3 || attributes.stdout.includes("\uFFFD"))
      return unverified;

    for (const [index, path] of paths.entries()) {
      const offset = index * 3;
      const name = fields[offset + 2];
      if (fields[offset] !== path || fields[offset + 1] !== "filter" || name === undefined) return unverified;
      if (name === "unspecified" || name === "unset") continue;
      const key = `filter.${name}`;
      if (enabled.has(`${key}.process`) || enabled.has(`${key}.smudge`)) return "matched" as const;
    }
  },
  Effect.catch(() => Effect.succeed(unverified)),
);
