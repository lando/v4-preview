import { expect } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LandofileWriteValidationError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "repair-advice-for-stored-keys-only",
    reason: "A rejected registry name needs a corrected write, not an unset of an unwritten key",
    tags: ["config", "cli"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const conf = join(context.testDir, "registry-config");
        const file = join(conf, "config.yml");
        const env = { LANDO_USER_CONF_ROOT: conf };
        const path = ["registryMirrors", "index.docker.io"];
        const before = "{}\n";
        yield* Effect.promise(() => mkdir(conf));
        yield* Effect.promise(() => writeFile(file, before));

        const rejected = yield* context.runCli(
          [
            "lando",
            "config",
            "set",
            'registryMirrors["index.docker.io"]',
            '["mirror.gcr.io"]',
            "--type",
            "json",
            "--format=json",
          ],
          { env },
        );
        expect(rejected.exitCode).toBe(1);
        const { error }: { readonly error: LandofileWriteValidationError } = JSON.parse(rejected.stdout);
        expect(error).toMatchObject({
          _tag: "LandofileWriteValidationError",
          issues: [
            {
              path,
              kind: "key-name",
              source: { layer: "config-file" },
              suggestion: expect.any(String),
            },
          ],
        });
        expect(error.remediation).toContain("Write docker.io");
        expect(error.remediation).not.toContain("lando config unset");
        expect(error.issues[0]?.suggestion).not.toContain("lando config unset");
        expect(yield* Effect.promise(() => readFile(file, "utf8"))).toBe(before);

        yield* Effect.promise(() =>
          writeFile(file, 'registryMirrors: { index.docker.io: ["mirror.gcr.io"] }\n'),
        );
        const validated = yield* context.runCli("lando config validate --format=json", { env });
        expect(validated.exitCode).toBe(1);
        const repairIssue = {
          path,
          kind: "key-name",
          suggestion: expect.stringContaining("lando config unset"),
        };
        expect(JSON.parse(validated.stdout).error.issues).toMatchObject([repairIssue]);

        const repaired = yield* context.runCli("lando config set logLevel debug --format=json", { env });
        expect(repaired.exitCode).toBe(0);
        expect(JSON.parse(repaired.stdout).warnings).toContainEqual(
          expect.objectContaining({
            code: "LANDO_CONFIG_PREEXISTING_ISSUES",
            issues: [expect.objectContaining(repairIssue)],
          }),
        );
      }),
  },
];
