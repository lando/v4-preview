import { expect } from "bun:test";
import { ok } from "node:assert/strict";
import { StreamFrame } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(StreamFrame));

export const cases: readonly GuideCase[] = [
  {
    id: "extension-smoke",
    reason: "Prove that start builds a working site around a module checkout",
    tags: ["@smoke"],
    layer: "e2e",
    timeout: 900_000,
    run: (context) =>
      Effect.gen(function* () {
        const run = Effect.fnUntraced(function* (command: string) {
          const result = yield* context.runCli(command);
          expect(result.exitCode, result.stderr || result.stdout).toBe(0);
          return result.stdout;
        });
        yield* context.fixtures.use("example-module");
        yield* run(
          "lando init . --recipe drupal-contrib --name=contrib-smoke --yes --answer=project=example",
        );
        yield* Effect.addFinalizer(() => run("lando destroy -y --volumes").pipe(Effect.orDie));

        // A failed sync leaves the app running. Surface its redacted cause before invoking Drush.
        const output = yield* run("lando start --format=json");
        const frame = decodeFrame(output.trimEnd().split("\n").at(-1) ?? "");
        ok(frame._tag === "result" && frame.envelope.command === "app:start" && frame.envelope.ok);
        const failure = frame.envelope.warnings.find(
          (warning) => warning.code === "LANDO_EVENT_STEP_FAILED" && warning.context?.event === "post-start",
        );
        expect(failure, failure?.message).toBeUndefined();

        expect(yield* run("lando drush status --field=drupal-version")).toMatch(/^11\./);
        expect(yield* run("lando composer show drush/drush --format=json")).toMatch(
          /"versions":\s*\[\s*"v?13\./,
        );
        expect(yield* run("lando phpunit tests/src/Unit")).toContain("OK (1 test");
        expect(yield* run("lando drupal-contrib-sync")).toContain("is up to date");
      }),
  },
];
