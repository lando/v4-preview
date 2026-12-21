import { expect, test } from "bun:test";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { HostEnvironment, PathsService } from "@lando/sdk/services";
import type { DatabaseAdminSeedFailure } from "@lando/state-store/database-admin-seed-policy";
import { Effect } from "effect";
import { publishAdminSeedUnavailable } from "../../src/lifecycle/activation-credential-warnings.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";

const ADVICE = "Or run `lando doctor --section lando-roots --fix`.";
const env = { HOME: "/home/dev" };
const defaultPaths = makeLandoPaths({
  env,
  platform: "linux",
  sources: { user: false, env: false },
});
const defaultDataRoot = defaultPaths.roots.userDataRoot;

const warningFor = (failure: DatabaseAdminSeedFailure, dataRoot: string) =>
  Effect.gen(function* () {
    const collector = makeCommandWarnings();
    yield* publishAdminSeedUnavailable({
      failure,
      seedPath: `${dataRoot}/db-admin/key.v1`,
      dataRoot,
    }).pipe(
      Effect.provideService(RedactionService, makeRedactionService()),
      Effect.provideService(PathsService, defaultPaths),
      Effect.provideService(HostEnvironment, env),
      Effect.provideService(CommandWarnings, collector),
      Effect.provide(Events.layerRuntime),
    );
    return (yield* collector.list)[0];
  }).pipe(Effect.runPromise);

test("a permission refusal naming the platform-default data root appends the doctor fix sentence", async () => {
  const warning = await warningFor(
    {
      _tag: "DatabaseAdminSeedRefusal",
      reason: "world-writable",
      path: defaultDataRoot,
      mode: 0o777,
    },
    defaultDataRoot,
  );

  expect(warning?.remediation).toContain(`chmod o-w '${defaultDataRoot}'`);
  expect(warning?.remediation).toContain(ADVICE);
});

test("a world-writable overridden data root gets the manual remedy without the doctor fix sentence", async () => {
  const override = "/custom/data";
  const warning = await warningFor(
    {
      _tag: "DatabaseAdminSeedRefusal",
      reason: "world-writable",
      path: override,
      mode: 0o777,
    },
    override,
  );

  expect(warning?.remediation).toContain(`chmod o-w '${override}'`);
  expect(warning?.remediation).not.toContain(ADVICE);
});

test.each(["foreign-owner", "symlink", "not-directory"] as const)(
  "a %s refusal at the default data root does not offer the repair",
  async (reason) => {
    const warning = await warningFor(
      {
        _tag: "DatabaseAdminSeedRefusal",
        reason,
        path: defaultDataRoot,
      },
      defaultDataRoot,
    );

    expect(warning?.remediation).not.toContain(ADVICE);
  },
);

test("refusals naming seed material or other reasons do not offer the directory repair", async () => {
  const seedFile = await warningFor(
    {
      _tag: "DatabaseAdminSeedRefusal",
      reason: "insecure-mode",
      path: `${defaultDataRoot}/db-admin/key.v1`,
      mode: 0o644,
    },
    defaultDataRoot,
  );
  const nonPermission = await warningFor(
    {
      _tag: "DatabaseAdminSeedRefusal",
      reason: "unreadable",
      path: defaultDataRoot,
    },
    defaultDataRoot,
  );

  expect(seedFile?.remediation).not.toContain(ADVICE);
  expect(nonPermission?.remediation).not.toContain(ADVICE);
});
