import { expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import { withAppMutationLock } from "@lando/engine/operations/app-mutation-lock";
import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { PortablePath, ServiceName } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { InteractionService, type InteractionServiceShape, type LandoEvent } from "@lando/sdk/services";
import { Deferred, Effect, Fiber } from "effect";
import { storageResetSpec } from "../../../src/cli/command-specs/app-storage";
import { storageResetQuestion } from "../../../src/cli/commands/storage";
import { runWithRendererHandling } from "../../../src/cli/renderer-boundary";
import { makeInteractionService } from "../../../src/interaction/service";
import { makeTestInteractionService } from "../../../src/testing/interaction";
import { invocationResult, storageTestApp } from "../../_support/storage-reset-cli";

const runPrompt = async (
  app: Effect.Success<typeof storageTestApp>,
  interaction: InteractionServiceShape,
  {
    format,
    service,
    observeEvent,
  }: {
    readonly format: "text" | "json" | "yaml";
    readonly service: string;
    readonly observeEvent?: (event: LandoEvent) => void;
  },
) => {
  const io = createBufferedRendererIO();
  const context = {
    ...app.host,
    io,
    setExitCode: () => {},
    ...(observeEvent === undefined ? {} : { observeEvent }),
  };
  await runWithRendererHandling(
    withAppDiscovery(
      app.root,
      storageResetSpec
        .run({ flags: { service: [service] } })
        .pipe(Effect.provideService(InteractionService, interaction)),
    ),
    {
      context,
      io,
      runtime: app.runtime(),
      command: storageResetSpec.id,
      resultSchema: storageResetSpec.resultSchema,
      rendererMode: "plain",
      resultFormat: format,
      render: (result, ctx) => storageResetSpec.render(result, undefined, ctx),
      formatError: ({ error }) => String(error),
    },
  );
  return { stdout: io.stdout(), stderr: io.stderr() };
};

test("escapes injected line and terminal controls after redacting a mount", () => {
  const file = "private-storage-token";
  const service = ServiceName.make("db\u001b");
  const target = PortablePath.make(`/var/${file}\nforged`);
  const { message, steps } = storageResetQuestion(
    {
      app: "fixture",
      reset: [
        {
          store: { name: `test-${file}`, scope: "service", kind: "data" },
          role: "data",
          mounts: [{ service, target }],
          databases: [],
        },
      ],
      kept: [],
      holders: [service],
      recreated: [],
      startScope: {
        services: [service],
        mayReplaceDriftedContainers: true,
        mayDiscardAnonymousVolumes: true,
      },
    },
    createRedactor("secrets", { values: [file] }),
  );

  expect(steps).toEqual([
    "Remove the containers of db\\u001b that use the volumes.",
    "Delete volume test-[redacted].",
    "Start db\\u001b on fresh storage.",
  ]);
  expect(message).not.toContain(file);
  expect(message).not.toContain("\u001b");
  expect(message).toContain("db\\u001b: /var/[redacted]\\u000aforged");
});

test.each(["text", "json", "yaml"] as const)(
  "a terminal decline leaves the app untouched, the disclosure on stderr, and no incomplete-operation warning (%s)",
  (format) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* storageTestApp;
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
            const interaction = makeInteractionService({ stdin, stderr });
            const run = yield* Effect.promise(() => runPrompt(app, interaction, { format, service: "db" }));
            expect(run.stderr).toContain("db: /var/lib/mysql");
            expect(run.stdout).not.toContain("db: /var/lib/mysql");
            expect(`${run.stdout}${run.stderr}`).not.toContain("did not complete");
            expect(yield* app.provider.appliedPlans).toEqual([]);
          } finally {
            stdin.destroy();
            stderr.destroy();
          }
        }),
      ),
    ),
);

test.each([false, true])("terminal approval binds the previewed selection (changed=%s)", (changed) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* storageTestApp;
        const seeded = makeTestInteractionService({ answers: { confirm: "yes" } });
        const interaction = InteractionService.of({
          ...seeded.service,
          isInteractive: Effect.succeed(true),
          confirm: (spec) =>
            (changed
              ? Effect.promise(() => Bun.write(app.file, app.landofile.replace("/third", "/replacement")))
              : Effect.void
            ).pipe(Effect.andThen(seeded.service.confirm(spec))),
        });
        const run = yield* Effect.promise(() =>
          runPrompt(app, interaction, { format: "json", service: "files" }),
        );
        const envelope = invocationResult(run.stdout);
        expect(seeded.transcript()).toHaveLength(1);
        if (changed) {
          expect(envelope).toMatchObject({
            ok: false,
            error: { _tag: "ServiceStorageResetError", reason: "selection-changed" },
          });
          expect(yield* app.provider.appliedPlans).toEqual([]);
        } else {
          expect(envelope.ok).toBe(true);
        }
      }),
    ),
  ),
);

test.each([
  { changed: "provider", holders: ["files"] },
  { changed: "mount", holders: ["files"] },
  { changed: "start scope", holders: ["files"] },
  { changed: "storage", holders: [] },
] as const)(
  "refuses approved reset if the $changed changes while waiting for the app lock",
  ({ changed, holders }) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* storageTestApp;
          const before = [
            "name: storage-fixture",
            "services:",
            "  base:",
            "    type: compose",
            "    image: alpine",
            "  files:",
            "    type: compose",
            "    image: alpine",
            "    storage:",
            "      - store: stable",
            "        target: /original",
            "",
          ].join("\n");
          const after = {
            provider: `provider: docker\n${before}`,
            mount: before.replace("/original", "/replacement"),
            "start scope": before.replace("    storage:", "    depends_on:\n      - base\n    storage:"),
            storage: before.slice(0, before.indexOf("    storage:")),
          }[changed];
          yield* Effect.promise(() => Bun.write(app.file, before));
          const locked = yield* Deferred.make<void>();
          const unlock = yield* Deferred.make<void>();
          const waiting = Promise.withResolvers<void>();
          const holder = yield* withAppMutationLock(
            { id: "storage-fixture", root: app.root },
            Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(unlock))),
          ).pipe(Effect.provide(app.runtime()), Effect.forkChild);
          yield* Deferred.await(locked);
          const interaction = makeTestInteractionService({ answers: { confirm: "yes" } }).service;
          const run = runPrompt(
            app,
            { ...interaction, isInteractive: Effect.succeed(true) },
            {
              format: "json",
              service: "files",
              observeEvent: (event) => {
                if (event._tag === "lock.wait" && event.subject === "app") waiting.resolve();
              },
            },
          );
          yield* Effect.promise(() =>
            Promise.race([
              waiting.promise,
              run.then(({ stdout }) => {
                throw new TypeError(`Reset did not wait for its lock: ${stdout}`);
              }),
            ]),
          ).pipe(Effect.timeout("10 seconds"));
          yield* Effect.promise(() => Bun.write(app.file, after));
          yield* Deferred.succeed(unlock, undefined);
          yield* Fiber.join(holder);
          expect(invocationResult((yield* Effect.promise(() => run)).stdout)).toMatchObject({
            ok: false,
            error: { _tag: "ServiceStorageResetError", reason: "selection-changed", holders: [...holders] },
          });
          expect(yield* app.provider.appliedPlans).toEqual([]);
        }),
      ).pipe(Effect.timeout("15 seconds")),
    ),
);
