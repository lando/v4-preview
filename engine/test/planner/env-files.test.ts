import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";

import { loadTopLevelEnvFiles } from "../../src/planner/env-files.ts";

test("an env file path starts at the project or at the home folder, as a mount's does", async () => {
  const read: string[] = [];
  const fileSystem = {
    readText: (path: string) => Effect.sync(() => `N=${read.push(path)}\n`),
  } as never;
  const { inputs } = await Effect.runPromise(
    loadTopLevelEnvFiles({
      appRoot: "/app",
      envFiles: ["./a.env", "../b.env", "~/c.env", "/d.env"],
      fileSystem,
    }),
  );
  const paths = ["/app/a.env", "/b.env", join(homedir(), "c.env"), "/d.env"];
  expect(read).toEqual(paths);
  expect(inputs.map(({ path, source }) => [path, source])).toEqual(
    paths.map((source, index) => [["serviceDefaults", "env_file", index], source]),
  );
});

describe("env file validation issues", () => {
  test("keeps the parse diagnostic instead of a bare line label", async () => {
    const fileSystem = {
      readText: () => Effect.succeed("NOT VALID\n"),
    } as never;
    const result = await Effect.runPromise(
      Effect.result(
        loadTopLevelEnvFiles({
          appRoot: "/app",
          envFiles: [".env"],
          fileSystem,
        }),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result) || result.failure._tag !== "LandofileValidationError")
      throw new Error("Expected an env file validation error");
    const issue = result.failure.issues[0];
    expect(issue?.path).toEqual(["serviceDefaults", "env_file", 0]);
    expect(issue?.message).toContain("Expected KEY=VALUE.");
    expect(issue?.message.startsWith("line ")).toBe(false);
  });
});
