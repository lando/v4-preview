import { expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import { listAppStorage } from "@lando/engine/operations/storage-list";
import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { StoragePruneResult } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { InteractionService, type InteractionServiceShape } from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import { storagePruneSpec } from "../../../src/cli/command-specs/app/storage/prune";
import { storagePruneConfirmation } from "../../../src/cli/commands/storage-prune";
import { compiledCommandInputFromArgv } from "../../../src/cli/compiled-input";
import { runWithRendererHandling } from "../../../src/cli/renderer-boundary";
import { makeInteractionService } from "../../../src/interaction/service";
import { makeTestInteractionService } from "../../../src/testing/interaction";
import {
  atApp,
  invocationResult,
  storageTestApp,
  unusedVolumes,
  withRemovedDbService,
  withUnusedDbVolumes,
} from "../../_support/storage-reset-cli";

type StorageApp = Effect.Success<typeof storageTestApp>;

/** The volumes of the removed mysql `db` service: its home directory and its data. */
const dbVolumes = [
  expect.stringMatching(/^lando-storage-fixture--db--home--/u),
  "lando-storage-fixture--db--mysql-data",
];
const storeNames = (volumes: ReadonlyArray<{ readonly store: string }>) =>
  volumes.map(({ store }) => store).sort();

const pruneResult = (stdout: string) => {
  const envelope = invocationResult(stdout);
  if (!envelope.ok)
    throw new TypeError(`Expected a successful prune, got ${JSON.stringify(envelope.error)}.`);
  return Schema.decodeUnknownSync(StoragePruneResult)(envelope.result);
};

test.each([true, false])("repeated --approve prunes only matching tokens without a prompt (yes=%s)", (yes) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* storageTestApp;
        yield* withUnusedDbVolumes(app);
        const { unused } = yield* atApp(app, listAppStorage());
        const selected = unused.observed
          ? unused.volumes.find(({ store }) => store.endsWith("--mysql-data"))
          : undefined;
        if (!selected?.approval) throw new TypeError("Missing database approval");
        const input = compiledCommandInputFromArgv(storagePruneSpec.id, [
          "--approve",
          selected.approval,
          "--approve",
          "stale",
          "--approve",
          "stale",
          ...(yes ? ["--yes"] : []),
        ]);
        const result = yield* atApp(app, storagePruneSpec.run(input));
        expect(result.removed.map(({ store }) => store)).toEqual([selected.store]);
        expect(result.skipped).toMatchObject([{ reason: "not-approved" }]);
        expect(result).toMatchObject({ unmatchedApprovals: ["stale"] });
      }),
    ),
  ),
);

const runPrompt = async (
  app: StorageApp,
  interaction: InteractionServiceShape,
  format: "text" | "json" | "yaml",
) => {
  const io = createBufferedRendererIO();
  const context = { ...app.host, io, setExitCode: () => {} };
  await runWithRendererHandling(
    withAppDiscovery(
      app.root,
      storagePruneSpec.run({ flags: {} }).pipe(Effect.provideService(InteractionService, interaction)),
    ),
    {
      context,
      io,
      runtime: app.runtime(),
      command: storagePruneSpec.id,
      resultSchema: storagePruneSpec.resultSchema,
      rendererMode: "plain",
      resultFormat: format,
      render: (result) => storagePruneSpec.render(result),
      formatError: ({ error }) => String(error),
    },
  );
  return { stdout: io.stdout(), stderr: io.stderr() };
};

test.each(["text", "json", "yaml"] as const)(
  "a terminal decline deletes nothing and keeps the disclosure on stderr (%s)",
  (format) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* storageTestApp;
          yield* withUnusedDbVolumes(app);
          const stdin = Object.assign(new PassThrough(), { isTTY: true });
          const stderr = Object.assign(
            new Writable({
              write(_chunk, _encoding, callback) {
                callback(new Error("Prompt bypassed its invocation's stderr."));
              },
            }),
            { isTTY: true },
          );
          stdin.end("no\n");
          try {
            const run = yield* Effect.promise(() =>
              runPrompt(app, makeInteractionService({ stdin, stderr }), format),
            );
            expect(run.stderr).toMatch(
              /Delete 2 unused volumes of storage-fixture\? .*Lando takes no snapshot\./u,
            );
            expect(run.stderr).toMatch(
              /^ {2}\S*db\S* \((created \d{4}-\d{2}-\d{2}|creation date unknown)\)$/mu,
            );
            expect(run.stdout).not.toContain("unused volumes of storage-fixture");
          } finally {
            stdin.destroy();
            stderr.destroy();
          }
          expect(yield* unusedVolumes(app)).toEqual(dbVolumes);
        }),
      ),
    ),
);

test("a confirmed prompt names and removes the shared leftover container and both previewed volumes", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* storageTestApp;
        yield* withRemovedDbService(app);
        const seeded = makeTestInteractionService({ answers: { confirm: "yes" } });
        const interaction = InteractionService.of({ ...seeded.service, isInteractive: Effect.succeed(true) });
        const run = yield* Effect.promise(() => runPrompt(app, interaction, "json"));
        expect(seeded.transcript()).toHaveLength(1);
        const result = pruneResult(run.stdout);
        expect(result.containersRemoved).toEqual([{ service: "db", container: expect.any(String) }]);
        const [removed] = result.containersRemoved;
        if (!removed) throw new TypeError("No removed container");
        const shortId = removed.container.slice(0, 12);
        expect(seeded.transcript()[0]?.message).toContain(
          `held only by the leftover container of removed service ${removed.service} (${shortId})`,
        );
        expect(storagePruneSpec.render(result)).toContain(
          `Removed: leftover container of removed service ${removed.service} (${shortId})`,
        );
        expect(storeNames(result.removed)).toEqual(dbVolumes);
        expect(result.skipped).toEqual([]);
        expect(yield* unusedVolumes(app)).toEqual([]);
      }),
    ),
  ));

test("the disclosure redacts secrets and escapes terminal controls in every line", () => {
  const secret = "private-storage-token";
  const message = storagePruneConfirmation(
    {
      app: "fixture\u001b",
      volumes: [
        {
          store: `old-${secret}\nforged`,
          scope: "service",
          createdAt: DateTime.makeUnsafe("2026-12-01T00:30:00Z"),
          usage: { kind: "unheld" },
          approval: "old-approval",
        },
        {
          store: "queue",
          scope: "service",
          usage: { kind: "held", holders: ["queue\u0007-1"], heldBy: "app" },
        },
        {
          store: "cache",
          scope: "service",
          usage: { kind: "held", holders: ["mine"], heldBy: "other" },
        },
        {
          store: "export",
          scope: "service",
          usage: { kind: "helpers", holders: ["lando-helper"] },
          approval: "export-approval",
        },
        {
          store: "archive",
          scope: "service",
          usage: { kind: "helpers", holders: ["copy-in", "copy-out"] },
        },
        {
          store: "jobs",
          scope: "service",
          usage: {
            kind: "removed-service",
            containers: [{ service: "worker", container: "abcdef0123456789" }],
          },
        },
      ],
    },
    createRedactor("secrets", { values: [secret] }),
    // Six hours behind UTC: the volume was created on the evening of November 30 locally.
    DateTime.zoneMakeOffset(-6 * 60 * 60 * 1000),
  );
  expect(message).not.toContain(secret);
  expect(message.split("\n")).toEqual([
    "Delete 2 unused volumes of fixture\\u001b? No service in the Landofile mounts them. Lando takes no snapshot.",
    "  old-[redacted]\\u000aforged (created 2026-11-30)",
    "Kept: queue (mounted by container queue\\u0007-1; run `lando start` to reconcile this app's containers, then rerun `lando storage:prune`)",
    "Kept: cache (mounted by container mine; remove containers Lando doesn't manage for this app with your container runtime, then rerun `lando storage:prune`)",
    "  export (creation date unknown; held only by Lando data helpers)",
    expect.stringMatching(/^Kept: archive\b.*copy-in.*copy-out/u),
    expect.stringMatching(/^Kept: jobs\b.*worker.*abcdef012345/u),
  ]);
});

test("a held skip names how to free the volume by who holds it", () => {
  const rendered = storagePruneSpec.render({
    app: "fixture",
    containersRemoved: [],
    removed: [],
    skipped: [
      { store: "queue", scope: "service", reason: "held", holders: ["fixture--queue"], heldBy: "app" },
      { store: "cache", scope: "service", reason: "held", holders: ["mine"], heldBy: "other" },
      { store: "files", scope: "service", reason: "held", holders: [] },
    ],
  });
  expect(rendered.split("\n")).toEqual([
    "Kept: queue (mounted by container fixture--queue; run `lando start` to reconcile this app's containers, then rerun `lando storage:prune`)",
    "Kept: cache (mounted by container mine; remove containers Lando doesn't manage for this app with your container runtime, then rerun `lando storage:prune`)",
    "Kept: files (in use)",
  ]);
});
