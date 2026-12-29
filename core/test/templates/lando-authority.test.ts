import { expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { checkFragmentAuthority } from "../../src/cli/templates/lando-authority.ts";

const checkFragment = (fragment: Record<string, unknown>) =>
  Effect.runPromise(Effect.result(checkFragmentAuthority("/project", fragment, ".lando.yml")));

const check = (secrets: readonly unknown[]) =>
  checkFragment({ services: { app: { type: "node:22", secrets, build: { artifact: "true", secrets } } } });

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

test("a template may read env files and build images from inside the project only", async () => {
  const reading = (envFile: string, folder: string) =>
    checkFragment({
      serviceDefaults: { env_file: envFile },
      services: {
        app: { type: "compose", build: folder, env_file: [".env", envFile] },
        api: { type: "compose", build: { context: folder } },
      },
    });

  expect(Result.isSuccess(await reading("config/app.env", "./docker"))).toBe(true);
  expect(await reading("../app.env", "{{ env.HOME }}/docker")).toMatchObject({
    failure: {
      _tag: "TemplatePolicyError",
      hostExposures: [
        "build-context: services.<redacted>.build",
        "env-file: services.<redacted>.env_file.1",
        "build-context: services.<redacted>.build.context",
        "env-file: serviceDefaults.env_file",
      ],
    },
  });
});

test("a template may keep a container apart, but not send its output away", async () => {
  const service = (settings: Record<string, unknown>) =>
    checkFragment({ services: { app: { type: "node:22", ...settings } } });

  expect(
    Result.isSuccess(await service({ cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"] })),
  ).toBe(true);
  expect(await service({ logging: { driver: "syslog" } })).toMatchObject({
    failure: { hostExposures: ["container-security: services.<redacted>.logging"] },
  });
});
