import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Spelling } from "@lando/engine/commands/ownership";
import { Effect } from "effect";
import { builtInHelpNames } from "../../src/cli/built-in-help-names.ts";
import { commandNames } from "../../src/cli/help-names.ts";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context.ts";

describe("commandNames", () => {
  const spellings: ReadonlyArray<Spelling> = [
    { token: "app:greet", kind: "canonical" },
    { token: "hi", kind: "custom" },
    { token: "greet", kind: "name" },
  ];

  test.each([
    { taskName: true, primary: "hi", extras: ["greet", "app:greet"] },
    { taskName: false, primary: "hi", extras: ["app:greet"] },
  ])("orders custom bindings, then the task's name when shown ($taskName), then the id", (row) => {
    expect(commandNames("app:greet", spellings, { taskName: row.taskName })).toEqual({
      primary: row.primary,
      extras: row.extras,
    });
  });

  test("never prints a flag spelling", () => {
    const names = commandNames(
      "meta:version",
      [
        { token: "meta:version", kind: "canonical" },
        { token: "-v", kind: "alias" },
        { token: "version", kind: "alias" },
      ],
      { taskName: false },
    );
    expect(names).toEqual({ primary: "version", extras: ["meta:version"] });
  });

  test("leaves out a canonical id the command does not hold", () => {
    expect(commandNames("app:greet", [{ token: "hi", kind: "custom" }], { taskName: true })).toEqual({
      primary: "hi",
      extras: [],
    });
  });
});

test("help for a built-in that owns a reserved name never evaluates the cwd app", async () => {
  // Given an app whose TypeScript Landofile records each evaluation and binds a custom alias
  const root = await mkdtemp(join(tmpdir(), "lando-help-reserved-"));
  try {
    const marker = join(root, "evaluated");
    await writeFile(
      join(root, ".lando.ts"),
      `await Bun.write(${JSON.stringify(marker)}, "yes");\nexport default { name: "help-reserved", commandAliases: { custom: { sc: "apps:scratch:start" } } };\n`,
    );
    // When
    const names = await Effect.runPromise(
      builtInHelpNames("apps:scratch:start", undefined, undefined).pipe(
        Effect.provideService(CliInvocation, { ...processInvocationContext(), cwd: root }),
      ),
    );
    // Then its reserved name names it, and the app was never read
    expect(names.primary).toBe("scratch");
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
