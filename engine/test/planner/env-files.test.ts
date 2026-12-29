import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";

import { EnvFileReader } from "../../src/planner/env-file-reader.ts";
import { loadTopLevelEnvFiles } from "../../src/planner/env-files.ts";

test("an env file path starts at the project or at the home folder, as a mount's does", async () => {
  const read: string[] = [];
  const { inputs } = await Effect.runPromise(
    loadTopLevelEnvFiles({
      appRoot: "/app",
      envFiles: ["./a.env", "../b.env", "~/c.env", "/d.env"],
    }).pipe(
      Effect.provideService(EnvFileReader, (path) =>
        Effect.sync(() => ({ text: `N=${read.push(path)}\n`, location: path })),
      ),
    ),
  );
  const paths = ["/app/a.env", "/b.env", join(homedir(), "c.env"), "/d.env"];
  expect(read).toEqual(paths);
  expect(inputs.map(({ path, source }) => [path, source])).toEqual(
    paths.map((source, index) => [["serviceDefaults", "env_file", index], source]),
  );
});

describe("env file validation issues", () => {
  test("keeps the parse diagnostic instead of a bare line label", async () => {
    const result = await Effect.runPromise(
      Effect.result(
        loadTopLevelEnvFiles({
          appRoot: "/app",
          envFiles: [".env"],
        }).pipe(
          Effect.provideService(EnvFileReader, (path) =>
            Effect.succeed({ text: "NOT VALID\n", location: path }),
          ),
        ),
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
