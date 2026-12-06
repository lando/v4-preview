import { describe, expect, test } from "bun:test";
import { CommandAliasConflictError } from "@lando/sdk/errors";
import { EmptyResultSchema, validateCommandSpec } from "../../src/cli/spec/command-base.ts";

describe("validateCommandSpec alias reservation", () => {
  test("rejects a foreign command spec claiming the bare run alias", () => {
    expect(() =>
      validateCommandSpec({
        id: "app:my-plugin-cmd",
        resultSchema: EmptyResultSchema,
        topLevelAlias: "run",
      }),
    ).toThrow(CommandAliasConflictError);
  });

  test("rejects a foreign command spec claiming a scratch:* alias", () => {
    expect(() =>
      validateCommandSpec({
        id: "app:my-plugin-cmd",
        resultSchema: EmptyResultSchema,
        topLevelAlias: ["scratch:mine"],
      }),
    ).toThrow(CommandAliasConflictError);
  });

  test("allows the owning built-in to claim its reserved aliases", () => {
    expect(() =>
      validateCommandSpec({
        id: "apps:scratch:run",
        resultSchema: EmptyResultSchema,
        topLevelAlias: ["scratch:run", "run"],
      }),
    ).not.toThrow();
    expect(() =>
      validateCommandSpec({
        id: "apps:scratch:start",
        resultSchema: EmptyResultSchema,
        topLevelAlias: ["scratch:start", "scratch"],
      }),
    ).not.toThrow();
  });
});
