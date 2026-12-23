import { expect } from "bun:test";
import { StreamFrame } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(StreamFrame));

export const cases: readonly GuideCase[] = [
  {
    id: "skipped-log-file",
    reason: "A provider without file-log support prints console lines and warns once about the skipped file.",
    tags: ["cli", "logs"],
    layer: "scenario",
    faults: ["provider.no-log-files"],
    run: (context) =>
      Effect.gen(function* () {
        yield* context.fixtures.use("declared-source");
        const started = yield* context.runCli("lando start --format=json");
        expect(started.exitCode, started.stderr).toBe(0);

        for (const mode of ["", " --follow"]) {
          const json = yield* context.runCli(`lando logs${mode} --format=json`);
          expect(json.exitCode, json.stderr).toBe(0);
          expect(json.stdout).toMatch(/"ready(?:\\n)?"/u);
          expect(json.stdout).not.toContain("follow:applog");
          const terminal = decodeFrame(json.stdout.trimEnd().split("\n").at(-1) ?? "");
          if (terminal._tag !== "result") throw new Error("expected a terminal result frame");
          expect(terminal.envelope.warnings).toMatchObject([
            { code: "LANDO_LOG_SOURCES_SKIPPED", context: { sources: "app:applog" } },
          ]);

          const text = yield* context.runCli(`lando logs${mode}`);
          expect(text.exitCode, text.stderr).toBe(0);
          expect(text.stdout).toContain("app stdout: ready");
          expect(text.stderr.split("app applog (/tmp/app.log)")).toHaveLength(2);
          expect(text.stderr).toContain("--source console");
        }

        const consoleOnly = yield* context.runCli("lando logs --source console --format=json");
        expect(consoleOnly.stdout).toContain('"ready"');
        expect(consoleOnly.stdout).not.toContain("LANDO_LOG_SOURCES_SKIPPED");
      }),
  },
];
