import { expect } from "bun:test";
import type { LandofileWriteValidationError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "reject-core-owned-default",
    reason: "A core-owned environment name is rejected without blaming its value",
    tags: ["config", "cli"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const rejected = yield* context.runCli(
          `lando config set serviceDefaults.environment '{"LANDO_APP_NAME":"blocked"}' --format=json`,
        );
        expect(rejected.exitCode).toBe(1);
        const { error }: { readonly error: LandofileWriteValidationError } = JSON.parse(rejected.stdout);
        const path = ["serviceDefaults", "environment", "LANDO_APP_NAME"];
        expect(error).toMatchObject({
          _tag: "LandofileWriteValidationError",
          issues: [{ path, kind: "key-name", message: expect.stringMatching(/\breserved\b|core-owned/i) }],
        });
        expect(error.remediation).toContain(path.join("."));
        expect(error.remediation).not.toMatch(/ takes |--type/);
        expect(rejected.stdout + rejected.stderr).not.toContain("as text:");
      }),
  },
];
