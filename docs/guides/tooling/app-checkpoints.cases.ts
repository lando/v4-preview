import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "sqlite-volume-boundary",
    reason: "Refuse a whole volume holding a declared SQLite file even when explicitly selected (#2915).",
    tags: ["checkpoints", "sqlite"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: checkpoint-sqlite
services:
  appserver:
    type: php:8.3
    sqlite:
      path: data/example.sqlite
    storage:
      - store: app-data
        target: /app/data
`,
          ),
        );
        const started = yield* context.runCli("lando start --format=json");
        expect(started.exitCode, started.stdout).toBe(0);
        for (const flags of [[], ["--store", "app-data"]]) {
          const refused = yield* context.runCli(["checkpoint:create", ...flags, "--format=json"]);
          expect(refused.exitCode, refused.stdout).toBe(1);
          expect(JSON.parse(refused.stdout)).toMatchObject({
            ok: false,
            error: {
              _tag: "AppCheckpointConflictError",
              reason: "overlapping-stores",
              message: expect.stringContaining("data/example.sqlite"),
              remediation: expect.stringContaining("--store sqlite-3eb002d8ba65f4480570db23531e91f1"),
            },
          });
        }
        const listed = yield* context.runCli("lando checkpoint:list --format=json");
        expect(listed.exitCode, listed.stdout).toBe(0);
        expect(JSON.parse(listed.stdout)).toMatchObject({ result: { checkpoints: [] } });
      }),
  },
];
