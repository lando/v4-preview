import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLandofile } from "@lando/landofile/parser";
import { acquireColdConfig } from "@lando/paths";
import { InteractionCancelledError, InteractionUnavailableError } from "@lando/sdk/errors";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { AppConfigMigrateResultSchema } from "../../src/cli/commands/app-config-migrate.ts";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context";
import { makeTestInteractionService } from "../../src/testing/interaction.ts";
import { interruptBeforeBatchPublication } from "../_support/interrupted-managed-file-batch.ts";
import { appConfigMigrateWithOwnerOnlyFileAccess as appConfigMigrate } from "../_support/private-file-access.ts";
import {
  conflictingSecondEdgeFixture,
  makeMigrationFixture,
  managedLandofile,
} from "./fixtures/recipe-migrations.ts";

const roots: string[] = [];
const originalDataRoot = process.env.LANDO_USER_DATA_ROOT;
afterEach(async () => {
  if (originalDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
  else process.env.LANDO_USER_DATA_ROOT = originalDataRoot;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const setup = async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-migrate-command-"));
  roots.push(cwd);
  process.env.LANDO_USER_DATA_ROOT = join(cwd, "state");
  const text = managedLandofile();
  await Bun.write(join(cwd, ".lando.yml"), text);
  const fixture = makeMigrationFixture();
  const recipes = new Map([
    [fixture.target.identity.recipeId, { snapshot: fixture.target, migrations: fixture.migrations }],
  ]);
  return { cwd, recipes, text, dataRoot: join(cwd, "state") };
};

test("previews all hunks without changing bytes when dry-run is non-interactive", async () => {
  // Given
  const input = await setup();
  // When
  const result = await Effect.runPromise(appConfigMigrate({ ...input, dryRun: true, nonInteractive: true }));
  // Then
  expect(Schema.is(AppConfigMigrateResultSchema)(result)).toBe(true);
  expect(result.edges.flatMap((edge) => edge.hunks)).toHaveLength(6);
  expect(await Bun.file(join(input.cwd, ".lando.yml")).text()).toBe(input.text);
});

test.each(["recipe: lamp", "recipe: lamp\nconfig: {php: '8.3'}"])(
  "sends the Lando 3 file %j to conversion, as loading it does",
  async (settings) => {
    const { cwd, recipes } = await setup();
    await Bun.write(join(cwd, ".lando.yml"), `name: app\n${settings}\n`);
    const result = await Effect.runPromise(appConfigMigrate({ cwd, recipes, nonInteractive: true }));
    expect(result.blocked).toEqual({
      reason: "invalid-provenance",
      detail: expect.stringContaining(".lando.yml is written for Lando 3. Convert it"),
      remediation: expect.stringContaining("lando app:config:translate --from lando3 --write"),
    });
  },
);

test("fails closed when selectable hunks lack non-interactive approval", async () => {
  // Given
  const input = await setup();
  // When
  const result = await Effect.runPromise(
    appConfigMigrate({ ...input, nonInteractive: true }).pipe(Effect.result),
  );
  // Then
  expect(await Bun.file(join(input.cwd, ".lando.yml")).text()).toBe(input.text);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "CommandConfirmationError",
      commandId: "app:config:migrate",
      reason: "non-interactive",
      remediation: expect.stringContaining("--dry-run"),
      steps: expect.arrayContaining([expect.stringMatching(/^Apply \w+ at /u)]),
    },
  });
});

test.each([
  {
    name: "a cancelled prompt",
    error: new InteractionCancelledError({ message: "Cancelled.", remediation: "Answer the prompt." }),
    reason: "declined",
  },
  {
    name: "a prompt that could not be shown",
    error: new InteractionUnavailableError({ message: "No terminal.", remediation: "Use a terminal." }),
    reason: "non-interactive",
  },
] as const)("$name ends the migration as $reason and changes nothing", async ({ error, reason }) => {
  const input = await setup();
  let asked = 0;
  const interaction = InteractionService.of({
    ...makeTestInteractionService().service,
    isInteractive: Effect.succeed(true),
    // The first change was approved, so stopping at the second must still discard it.
    confirm: () => Effect.suspend(() => (asked++ === 0 ? Effect.succeed(true) : Effect.fail(error))),
  });
  const result = await Effect.runPromise(
    appConfigMigrate(input).pipe(Effect.provideService(InteractionService, interaction), Effect.result),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "CommandConfirmationError",
      commandId: "app:config:migrate",
      reason,
      remediation: expect.stringContaining("--dry-run"),
      steps: expect.arrayContaining([expect.stringMatching(/^Apply \w+ at /u)]),
    },
  });
  expect(asked).toBe(2);
  expect(await Bun.file(join(input.cwd, ".lando.yml")).text()).toBe(input.text);
});

test("answering no to one change skips only that change", async () => {
  const input = await setup();
  const asked: string[] = [];
  const interaction = InteractionService.of({
    ...makeTestInteractionService().service,
    isInteractive: Effect.succeed(true),
    confirm: ({ message }) => Effect.sync(() => asked.push(message) !== 1),
  });
  const result = await Effect.runPromise(
    appConfigMigrate(input).pipe(Effect.provideService(InteractionService, interaction), Effect.result),
  );
  expect(result._tag).toBe("Success");
  expect(asked.length).toBeGreaterThan(1);
  expect(await Bun.file(join(input.cwd, ".lando.yml")).text()).not.toBe(input.text);
});

test("preserves an edit made while migration approval is pending", async () => {
  // Given migration analysis over the original bytes and an interactive approval seam
  const input = await setup();
  const path = join(input.cwd, ".lando.yml");
  const concurrent = managedLandofile().replace("port: 80", "port: 9000");
  const interaction = makeTestInteractionService();
  let edited = false;
  const service = InteractionService.of({
    ...interaction.service,
    isInteractive: Effect.succeed(true),
    confirm: () =>
      Effect.promise(async () => {
        if (!edited) {
          edited = true;
          await Bun.write(path, concurrent);
        }
        return true;
      }),
  });

  // When the first confirmation edits the file before transaction preparation
  const result = await Effect.runPromise(
    appConfigMigrate(input).pipe(Effect.provideService(InteractionService, service), Effect.result),
  );

  // Then prepare reports a conflict and the concurrent bytes survive
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AppConfigMigrateCommitError", phase: "commit", reason: "conflict" },
  });
  expect(await Bun.file(path).text()).toBe(concurrent);
});

test("inspects pending recovery without locking when dry-run input is invalid", async () => {
  // Given
  const input = await setup();
  const path = join(input.cwd, ".lando.yml");
  const invalid = "invalid: [";
  await Bun.write(path, invalid);
  const batches = await interruptBeforeBatchPublication(
    {
      appRoot: input.cwd,
      operations: [{ kind: "write", path: ".lando.yml", content: input.text }],
    },
    input.dataRoot,
  );
  // When
  const result = await Effect.runPromise(appConfigMigrate({ ...input, dryRun: true }).pipe(Effect.result));
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ManagedFileTransactionError", reason: "pending-transaction", phase: "inspect" },
  });
  expect(await Bun.file(path).text()).toBe(invalid);
  expect(await Effect.runPromise(batches.readJournal(input.cwd))).toMatchObject({ state: "committing" });
});

test("does not create state or a backup on a clean dry-run", async () => {
  // Given
  const input = await setup();
  // When
  const result = await Effect.runPromise(appConfigMigrate({ ...input, dryRun: true, nonInteractive: true }));
  // Then
  expect(await readdir(input.cwd)).toEqual([".lando.yml"]);
  expect(result.mode).toBe("dry-run");
});

test("writes the final producer and verified backup without a batch journal", async () => {
  // Given
  const input = await setup();
  // When
  const invocation = processInvocationContext();
  const { coldConfig } = acquireColdConfig({
    env: { ...invocation.env, LANDO_USER_DATA_ROOT: join(input.cwd, ".lando.yml") },
  });
  const result = await Effect.runPromise(
    appConfigMigrate({ ...input, yes: true }).pipe(
      Effect.provideService(CliInvocation, { ...invocation, coldConfig }),
    ),
  );
  // Then
  expect(result.status).toBe("committed");
  const content = await Bun.file(join(input.cwd, ".lando.yml")).text();
  expect(content).toContain("    depends_on: [db]\n");
  const written = await Effect.runPromise(
    parseLandofile({
      file: join(input.cwd, ".lando.yml"),
      content,
      cwd: input.cwd,
    }),
  );
  expect(written).toMatchObject({ recipe: { producer: makeMigrationFixture().target.identity } });
  const digest = new Bun.CryptoHasher("sha256").update(input.text).digest("hex");
  expect(await Bun.file(join(input.cwd, `.lando.yml.bak.${digest}`)).text()).toBe(input.text);
  expect(await readdir(input.dataRoot, { recursive: true })).not.toEqual(
    expect.arrayContaining([expect.stringMatching(/(?:^|[/\\])transaction\.json$/u)]),
  );
});

test("commits the satisfied first edge to disk when the second edge blocks", async () => {
  // Given a real Landofile whose taken-over port blocks only the second migration edge
  const input = await setup();
  const fixture = conflictingSecondEdgeFixture();
  const path = join(input.cwd, ".lando.yml");
  await Bun.write(path, managedLandofile().replace("port: 80", "port: 9000"));

  // When the command applies every selectable hunk
  const result = await Effect.runPromise(appConfigMigrate({ ...input, yes: true }));

  // Then the first edge is durably committed and the blocking second edge is not fabricated as applied
  expect(result.status).toBe("partial");
  expect(result.edges.map((edge) => edge.status)).toEqual(["satisfied", "blocked"]);
  const written = await Effect.runPromise(
    parseLandofile({ file: path, content: await Bun.file(path).text(), cwd: input.cwd }),
  );
  expect(written).toMatchObject({
    recipe: { producer: fixture.snapshots[1].identity },
    services: { appserver: { port: 9000, environment: { FEATURE: "enabled" } } },
  });
});

test("preserves bytes when an approved migration is repeated", async () => {
  // Given
  const input = await setup();
  await Effect.runPromise(appConfigMigrate({ ...input, yes: true }));
  const before = await Bun.file(join(input.cwd, ".lando.yml")).text();
  // When
  const result = await Effect.runPromise(appConfigMigrate(input));
  // Then
  expect(result).toMatchObject({ status: "no-op", noMutation: "already-current" });
  expect(await Bun.file(join(input.cwd, ".lando.yml")).text()).toBe(before);
});

test("maps engine blocking edges to blocked and skipped when the first edge cannot land", async () => {
  // Given
  const input = await setup();
  const fixture = makeMigrationFixture();
  const recipes = new Map([
    [fixture.target.identity.recipeId, { snapshot: fixture.target, migrations: fixture.nonCanonical }],
  ]);
  // When
  const result = await Effect.runPromise(appConfigMigrate({ ...input, recipes, dryRun: true }));
  // Then
  expect(result.edges.map((edge) => edge.status)).toEqual(["blocked", "skipped"]);
  expect(result.status).toBe("blocked");
});

test("fails closed when a valid recorded recipe is absent from the injected source", async () => {
  // Given
  const input = await setup();
  // When
  const result = await Effect.runPromise(
    appConfigMigrate({ ...input, recipes: new Map(), dryRun: true }).pipe(Effect.result),
  );
  // Then
  expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "unknown-recipe" } });
});

test("omits target when blocked before a recipe identity resolves", async () => {
  // Given an opaque TypeScript app with no mappable recipe target
  const input = await setup();
  await Bun.write(join(input.cwd, ".lando.ts"), "throw new Error('opaque');\n");
  // When
  const result = await Effect.runPromise(appConfigMigrate({ ...input, dryRun: true }));
  // Then
  expect(result.status).toBe("blocked");
  expect(result.blocked?.reason).toBe("programmatic-landofile");
  expect("target" in result).toBe(false);
  expect(Schema.is(AppConfigMigrateResultSchema)(result)).toBe(true);
});
