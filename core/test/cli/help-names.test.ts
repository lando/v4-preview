import { describe, expect, test } from "bun:test";
import type { Spelling } from "@lando/engine/commands/ownership";

import { commandNames } from "../../src/cli/help-names.ts";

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
