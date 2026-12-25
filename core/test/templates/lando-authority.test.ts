import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { checkFragmentAuthority } from "../../src/cli/templates/lando-authority.ts";

const check = (secrets: readonly unknown[]) =>
  Effect.runPromise(
    Effect.result(
      checkFragmentAuthority(
        "/project",
        { services: { app: { type: "node:22", secrets, build: { artifact: "true", secrets } } } },
        ".lando.yml",
      ),
    ),
  );

test("a template may give a service a secret straight from a store", async () => {
  expect(
    Result.isSuccess(
      await check([
        "${secret:API_KEY}",
        "{{ secrets.API_KEY }}",
        { source: "${secret:op://team/npm/token}", target: "npm" },
      ]),
    ),
  ).toBe(true);
});

test("a template may not give a service a secret it does not declare", async () => {
  expect(await check(["API_KEY"])).toMatchObject({
    failure: {
      _tag: "TemplatePolicyError",
      hostExposures: [
        "secret-file: services.<redacted>.secrets.0",
        "secret-file: services.<redacted>.build.secrets.0",
      ],
    },
  });
});
