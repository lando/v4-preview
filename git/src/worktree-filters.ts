import { Effect } from "effect";
import type { GitConfigEntry, worktreeGit } from "./worktree-repository.ts";

const unverified = "unverified" as const;

/** A successful checkout must not fail if private Git output exceeds the runner's capture limit. */
export const inspectCheckoutFilters = Effect.fnUntraced(
  function* (git: ReturnType<typeof worktreeGit>, filters: readonly GitConfigEntry[]) {
    if (filters.length === 0) return;
    // Keep the index listing to named filters. Driver names such as "example=driver"
    // cannot be encoded in an attr pathspec, so ask Git for their values in bulk.
    const entries = yield* git.checked(
      [
        "ls-files",
        "--stage",
        "-z",
        "--",
        ":(exclude,attr:!filter)",
        ":(exclude,attr:filter)",
        ":(exclude,attr:-filter)",
      ],
      filters,
    );
    if (entries === "") return;
    if (!entries.endsWith("\0") || entries.includes("\uFFFD")) return unverified;
    const paths: string[] = [];
    for (const entry of entries.slice(0, -1).split("\0")) {
      if (entry.startsWith("120000 ") || entry.startsWith("160000 ")) continue;
      const tab = entry.indexOf("\t");
      if (!entry.startsWith("100") || tab < 0 || tab === entry.length - 1) return unverified;
      paths.push(entry.slice(tab + 1));
    }
    if (paths.length === 0) return;
    const attributes = yield* git.checked(
      ["check-attr", "--cached", "-z", "--stdin", "filter"],
      filters,
      `${paths.join("\0")}\0`,
    );
    const fields = attributes.split("\0");
    if (fields.pop() !== "" || fields.length !== paths.length * 3 || attributes.includes("\uFFFD"))
      return unverified;

    // Only the last assignment for each command counts. With -z the first LF
    // separates key and value; commands themselves may contain line breaks.
    const config = yield* git.run(["config", "--null", "--get-regexp", "^filter\\..+\\.(process|smudge)$"]);
    if (config.exitCode === 1 && config.stderr === "") return;
    if (config.exitCode !== 0 || !config.stdout.endsWith("\0")) return unverified;
    const enabled = new Map<string, boolean>();
    for (const entry of config.stdout.slice(0, -1).split("\0")) {
      const separator = entry.indexOf("\n");
      if (separator < 0) return unverified;
      enabled.set(entry.slice(0, separator), entry.length > separator + 1);
    }
    for (const [index, path] of paths.entries()) {
      const offset = index * 3;
      if (fields[offset] !== path || fields[offset + 1] !== "filter") return unverified;
      const key = `filter.${fields[offset + 2]}`;
      if (enabled.get(`${key}.process`) || enabled.get(`${key}.smudge`)) return "matched" as const;
    }
  },
  Effect.catch(() => Effect.succeed(unverified)),
);
