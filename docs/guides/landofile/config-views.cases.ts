import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "inspect-malformed-assignments",
    reason: "Keep list indexes and masking until another layer makes composition impossible.",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const get = "lando app:config get services.web.environment --format=json";
        const canonical = join(context.testDir, ".lando.yml");
        const local = join(context.testDir, ".lando.local.yml");
        yield* Effect.promise(() =>
          Bun.write(
            canonical,
            `name: inspect
services:
  web:
    environment: [DEBUG, MODE=dev, API_TOKEN=canary-432]
`,
          ),
        );
        yield* Effect.promise(() => Bun.write(local, "services:\n  web:\n    environment: {}\n"));
        const masked = ["DEBUG", "MODE=dev", "API_TOKEN=[redacted]"];
        const raw = yield* context.runCli(`${get} --source=raw`);
        expect(raw.exitCode).toBe(0);
        expect(raw.stdout + raw.stderr).not.toContain("canary-432");
        expect(JSON.parse(raw.stdout).result.value).toMatchObject([{ document: masked }, { document: {} }]);
        const merged = yield* context.runCli(`${get} --source=merged`);
        expect(merged.exitCode).toBe(0);
        expect(merged.stdout + merged.stderr).not.toContain("canary-432");
        expect(JSON.parse(merged.stdout).result.value).toEqual(masked);

        yield* Effect.promise(() => Bun.write(local, "services:\n  web:\n    environment: [PORT=80]\n"));
        const mixed = yield* context.runCli(`${get} --source=merged`);
        expect(mixed.exitCode).not.toBe(0);
        expect(mixed.stdout + mixed.stderr).not.toContain("canary-432");
        expect(JSON.parse(mixed.stdout).error).toMatchObject({
          _tag: "LandofileValidationError",
          issues: [
            {
              reason: "environment.bare-entry",
              path: ["services", "web", "environment", 0],
              source: { layer: "canonical", file: canonical },
              line: 4,
              column: 19,
            },
          ],
        });
      }),
  },
  {
    id: "inspect-assignment-expression",
    reason: "A merged list needs a literal name even when no other layer contributes.",
    tags: ["config"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const canonical = join(context.testDir, ".lando.yml");
        const view = "lando app:config get services.web.environment --source merged --format=json";
        const write = (entry: string) =>
          Effect.promise(() =>
            Bun.write(canonical, `name: inspect\nservices:\n  web:\n    environment: ["${entry}"]\n`),
          );
        yield* write("{{ env.DEBUG }}");
        const invalid = yield* context.runCli(view);
        expect(invalid.exitCode).toBe(1);
        expect(JSON.parse(invalid.stdout).error.issues).toMatchObject([
          { rule: "unsupported-expression", path: ["services", "web", "environment", 0] },
        ]);
        yield* write("DEBUG={{ env.DEBUG }}");
        const valid = yield* context.runCli(view);
        expect(valid.exitCode, valid.stdout).toBe(0);
        expect(JSON.parse(valid.stdout).result.value).toEqual(["DEBUG={{ env.DEBUG }}"]);
      }),
  },
];
