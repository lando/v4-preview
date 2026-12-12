import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { BUILT_IN_COMMAND_META_BY_ID } from "../../src/cli/built-in-command-meta.ts";
import { loadedBuiltIns } from "../_support/built-in-specs.ts";

const repoRoot = resolve(import.meta.dirname, "../../..");

describe("built-in command metadata and reference", () => {
  test("pure metadata matches every loaded executable spec and preserves typed option metadata", () => {
    expect(BUILT_IN_COMMAND_META_BY_ID["meta:config"]?.args?.subcommand).toMatchObject({
      options: ["view", "get", "set", "unset", "edit", "validate", "describe", "telemetry", "translate"],
    });
    for (const id of [
      "meta:config",
      "app:config",
      "app:config:set",
      "meta:global:config",
      "meta:global:config:set",
    ]) {
      const typeFlag = BUILT_IN_COMMAND_META_BY_ID[id]?.flags?.type;
      expect(typeFlag).toMatchObject({ options: ["string", "number", "boolean", "json", "yaml"] });
      expect(typeFlag).not.toHaveProperty("default");
    }
    for (const { entry, spec } of loadedBuiltIns) {
      expect(spec.id).toBe(entry.meta.id);
      expect(spec.summary).toBe(entry.meta.summary);
      expect(spec.bootstrap).toBe(entry.meta.bootstrap);
    }
  });

  test("command reference preserves metadata-keyed arguments and flags", async () => {
    const reference = await readFile(resolve(repoRoot, "docs/reference/commands.mdx"), "utf8");
    expect(reference).toContain("## `lando db:export`");
    expect(reference).toContain("Provided by `@lando/sql`.");
    expect(reference).toContain("| `--yes, -y` |");
    expect(reference).toContain(
      "| `command` | Command argv after `--`. An optional service name may come first. |",
    );
    expect(reference).toContain("| `--follow, -f` | Stream new log lines until interrupted. |");
    expect(reference).toContain(
      "| `subcommand` | Subcommand to run (default: view). (one of `view`, `get`, `set`, `unset`, `edit`, `validate`, `describe`, `telemetry`, `translate`) |",
    );
  });
});
