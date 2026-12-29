import { expect } from "bun:test";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import { RunOf, envelopeOf, podman, runWith } from "./secret-case-support.ts";

const MISSING_APP = "missing-secrets-live";
const missingLandofile = (seconds: number) => `name: ${MISSING_APP}
primary: web
services:
  web:
    type: compose
    image: alpine:3.22
    command: ["sleep", "${seconds}"]
    environment:
      FIRST_KEY: "\${secret:FIRST_KEY}"
      SECOND_KEY: "\${secret:SECOND_KEY}"
`;
const ALL_MISSING = {
  _tag: "SecretsUnavailableError",
  failures: [
    { _tag: "SecretNotFoundError", id: "FIRST_KEY", services: ["web"] },
    { _tag: "SecretNotFoundError", id: "SECOND_KEY", services: ["web"] },
  ],
};

export const cases: readonly GuideCase[] = [
  {
    id: "missing-secrets-stop-nothing-live",
    reason:
      "A restart with a changed setting names every missing secret in one error and leaves the app running, and a restart that changes nothing needs none",
    tags: ["secrets"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const cli = runWith(context, {});
        const write = (landofile: string) =>
          Effect.promise(() => Bun.write(join(context.testDir, ".lando.yml"), landofile));
        const observe = podman(`/v1.41/containers/lando-${MISSING_APP}--web/json`).pipe(
          Effect.map((body) => Schema.decodeUnknownSync(RunOf)(body.toString())),
        );
        yield* write(missingLandofile(600));
        yield* Effect.addFinalizer(() => cli("lando destroy --yes --volumes").pipe(Effect.orDie));

        const neverStarted = yield* context.runCli("lando start --trust-project --format=json");
        expect(envelopeOf(neverStarted.stdout).error).toMatchObject(ALL_MISSING);

        yield* runWith(context, {
          LANDO_SECRET_FIRST_KEY: "first-missing-canary",
          LANDO_SECRET_SECOND_KEY: "second-missing-canary",
        })("lando start --trust-project --format=json");
        const started = yield* observe;

        yield* cli("lando restart --format=json");
        const running = yield* observe;
        expect(running.Id).toBe(started.Id);

        yield* write(missingLandofile(601));
        for (const command of ["lando restart", "lando restart --service web"]) {
          const failed = yield* context.runCli(`${command} --format=json`);
          expect(failed.exitCode, command).not.toBe(0);
          expect(envelopeOf(failed.stdout).error, command).toMatchObject(ALL_MISSING);
          expect(yield* observe, command).toEqual(running);
        }
      }),
  },
];
