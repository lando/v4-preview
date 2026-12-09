import { expect, test } from "bun:test";
import { join } from "node:path";
import { type TestManagedFileStore, makeTestManagedFileStore } from "@lando/managed-file/testing";
import { FileNotFoundError, ManagedFileError } from "@lando/sdk/errors";
import { AppPlan, type ServicePlan } from "@lando/sdk/schema";
import { EventService, FileSystem, type LandoEvent, ManagedFileService } from "@lando/sdk/services";
import { Cause, Effect, Exit, Layer, Option, Schema, Stream } from "effect";
import { DOTENV_BLOCK_NOTICE, reconcileDotenvFiles } from "../../src/lifecycle/dotenv-files.ts";
import { withIncompleteStartNotice } from "../../src/operations/start-incomplete-notice.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";

const base = "/lando-memfs/app";
const metadata = { resolvedAt: "2026-10-21T00:00:00Z", source: ".lando.yml", runtime: 4 } as const;

type EncodedServicePlan = Schema.Codec.Encoded<typeof ServicePlan>;

const service = (name: string, dotenv?: ServicePlan["dotenv"]): EncodedServicePlan => ({
  name: name as ServicePlan["name"],
  type: "php:8.3",
  provider: "lando" as ServicePlan["provider"],
  environment: {},
  mounts: [],
  endpoints: [],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
  ...(dotenv === undefined ? {} : { dotenv }),
});

const planWith = (services: Record<string, EncodedServicePlan>): AppPlan =>
  Schema.decodeUnknownSync(AppPlan)({
    valueModel: 1,
    id: "dotenv-demo",
    name: "dotenv-demo",
    slug: "dotenv-demo",
    root: base,
    provider: "lando",
    services,
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
    extensions: {},
  });

const eventService = (events: Array<LandoEvent>) =>
  Layer.succeed(
    EventService,
    EventService.of({
      publish: (event) => Effect.sync(() => void events.push(event)),
      subscribe: () => Stream.die("unused subscription"),
      subscribeQueue: Effect.die("unused queue"),
      waitFor: () => Effect.never,
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.never,
      query: () => Effect.succeed([]),
    }),
  );

const fileSystemWith = (files: ReadonlyArray<string>) =>
  Layer.succeed(
    FileSystem,
    FileSystem.of({
      exists: (path) => Effect.succeed(files.includes(path)),
      read: () => Stream.die("unused"),
      readText: () => Effect.die("unused"),
      write: () => Effect.die("unused"),
      append: () => Effect.die("unused"),
      writeAtomic: () => Effect.die("unused"),
      stat: () => Effect.die("unused"),
      lstat: () => Effect.die("unused"),
      mkdir: () => Effect.die("unused"),
      remove: () => Effect.die("unused"),
      readDir: () => Effect.die("unused"),
      readFile: () => Effect.die("unused"),
      writeFile: () => Effect.die("unused"),
    }),
  );

const fileSystemWithStats = (
  paths: ReadonlyArray<string>,
  stats: Readonly<Record<string, { readonly dev: number; readonly ino: number }>>,
) =>
  Layer.succeed(
    FileSystem,
    FileSystem.of({
      exists: (path) => Effect.succeed(paths.includes(path)),
      read: () => Stream.die("unused"),
      readText: () => Effect.die("unused"),
      write: () => Effect.die("unused"),
      append: () => Effect.die("unused"),
      writeAtomic: () => Effect.die("unused"),
      stat: (path) => {
        const found = stats[path];
        return found === undefined
          ? Effect.fail(new FileNotFoundError({ message: `File not found: ${path}`, path }))
          : Effect.succeed({ size: 0, mtimeMs: 0, isFile: true, isDirectory: false, ...found });
      },
      lstat: () => Effect.die("unused"),
      mkdir: () => Effect.die("unused"),
      remove: () => Effect.die("unused"),
      readDir: () => Effect.die("unused"),
      readFile: () => Effect.die("unused"),
      writeFile: () => Effect.die("unused"),
    }),
  );

const run = <A>(
  effect: Effect.Effect<A, ManagedFileError, ManagedFileService>,
  options: {
    readonly store?: TestManagedFileStore;
    readonly events?: Array<LandoEvent>;
    readonly files?: ReadonlyArray<string>;
    readonly fileSystem?: Layer.Layer<FileSystem>;
  } = {},
): Promise<{ readonly store: TestManagedFileStore; readonly value: A }> => {
  const events = options.events ?? [];
  const program = Effect.gen(function* () {
    const store = options.store ?? (yield* makeTestManagedFileStore({ base }));
    return {
      store,
      value: yield* Effect.provideService(effect, ManagedFileService, store.service),
    };
  }).pipe(
    Effect.provide(eventService(events)),
    Effect.provide(options.fileSystem ?? fileSystemWith(options.files ?? [])),
  );
  return Effect.runPromise(program);
};

const block = (values: Readonly<Record<string, string>>, notice = DOTENV_BLOCK_NOTICE): string =>
  `# >>> lando:dotenv >>>\n# ${notice}\n${Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n")}\n# <<< lando:dotenv <<<`;

test("writes one block for two services naming the same file", async () => {
  // Given two services that declare keys of the same file.
  const plan = planWith({
    appserver: service("appserver", { file: ".env", values: { A: "1", B: "2" } }),
    worker: service("worker", { file: ".env", values: { A: "1", B: "2" } }),
  });
  // When the activation step reconciles the plan.
  const { store } = await run(reconcileDotenvFiles(plan));
  // Then the file holds one block with the sorted union and the notice line,
  // and no ledger entry was written.
  expect(store.read(".env")).toBe(`${block({ A: "1", B: "2" })}\n`);
  expect(store.ledger()).toEqual([]);
});

test("copies an existing seed before the block", async () => {
  const plan = planWith({
    appserver: service("appserver", { file: ".env", seed: ".env.example", values: { A: "1" } }),
  });
  const store = await Effect.runPromise(makeTestManagedFileStore({ base }));
  store.seed(".env.example", "APP_NAME=Laravel\n");
  const events: Array<LandoEvent> = [];
  await run(reconcileDotenvFiles(plan), { store, events, files: [`${base}/.env.example`] });
  expect(store.read(".env")).toBe(`APP_NAME=Laravel\n\n${block({ A: "1" })}\n`);
  expect(events.flatMap((event) => (event._tag === "message.info" ? [event.body] : []))).toEqual([
    "Lando created .env from .env.example and added its settings block.",
  ]);
});

test("never touches the managed-file service when no service declares dotenv", async () => {
  const plan = planWith({ appserver: service("appserver") });
  // No ManagedFileService is provided.
  await Effect.runPromise(reconcileDotenvFiles(plan));
});

test("fails with io remediation when the runtime has no managed-file service", async () => {
  const plan = planWith({ appserver: service("appserver", { file: ".env", values: { A: "1" } }) });
  const exit = await Effect.runPromiseExit(reconcileDotenvFiles(plan));
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("Expected a failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(error).toBeInstanceOf(ManagedFileError);
  if (!(error instanceof ManagedFileError)) throw error;
  expect(error.reason).toBe("io");
  expect(error.remediation).toContain("ManagedFileService is not available in this runtime");
});

test("maps a malformed block to conflict remediation and writes nothing", async () => {
  const plan = planWith({ appserver: service("appserver", { file: ".env", values: { A: "1" } }) });
  const store = await Effect.runPromise(makeTestManagedFileStore({ base }));
  store.seed(".env", "USER=1\n# >>> lando:dotenv >>>\n");
  const exit = await Effect.runPromiseExit(
    reconcileDotenvFiles(plan).pipe(Effect.provide(store.layer), Effect.provide(eventService([]))),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("Expected a failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(error).toMatchObject({
    _tag: "ManagedFileError",
    reason: "conflict",
    remediation: expect.stringContaining("Delete the marker lines and any leftover lines of the old block"),
  });
  expect(store.read(".env")).toBe("USER=1\n# >>> lando:dotenv >>>\n");
});

test("maps a path escape to path remediation", async () => {
  const plan = planWith({ appserver: service("appserver", { file: "../.env", values: { A: "1" } }) });
  const exit = await Effect.runPromiseExit(
    reconcileDotenvFiles(plan).pipe(
      Effect.provide((await Effect.runPromise(makeTestManagedFileStore({ base }))).layer),
    ),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("Expected a failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(error).toMatchObject({
    reason: "path",
    remediation: expect.stringContaining("inside the app root"),
  });
});

test("publishes one info message per create or update and none for a skip", async () => {
  const events: Array<LandoEvent> = [];
  const plan = planWith({ appserver: service("appserver", { file: ".env", values: { A: "1" } }) });
  const store = await Effect.runPromise(makeTestManagedFileStore({ base }));
  await run(reconcileDotenvFiles(plan), { store, events });
  const messages = events.flatMap((event) => (event._tag === "message.info" ? [event.body] : []));
  expect(messages).toEqual(["Lando created .env with its settings block."]);
  events.length = 0;
  await run(reconcileDotenvFiles(plan), { store, events });
  expect(events.flatMap((event) => (event._tag === "message.info" ? [event.body] : []))).toEqual([]);
});

const failingManagedFileService = (
  action: "create" | "skip-unchanged",
  reason: ManagedFileError["reason"] = "conflict",
  remediation = "The managed-file service rejected the write.",
) =>
  ManagedFileService.of({
    plan: (files) =>
      Effect.succeed({ entries: files.map((file) => ({ id: file.id, path: file.path, action })) }),
    apply: () =>
      Effect.fail(new ManagedFileError({ reason, operation: "apply", path: "config/app.env", remediation })),
    remove: () => Effect.succeed({ entries: [] }),
    status: Effect.succeed([]),
    adopt: () => Effect.void,
    release: () => Effect.void,
  });

const scriptedManagedFileService = (
  planned: "skip-unchanged" | "create",
  applied:
    | { readonly action: "create" | "update" | "skip-unchanged" }
    | { readonly reason: ManagedFileError["reason"]; readonly remediation: string },
) =>
  ManagedFileService.of({
    plan: (files) =>
      Effect.succeed({ entries: files.map((file) => ({ id: file.id, path: file.path, action: planned })) }),
    apply: (files) =>
      "action" in applied
        ? Effect.succeed({
            entries: files.map((file) => ({ id: file.id, path: file.path, action: applied.action })),
          })
        : Effect.fail(
            new ManagedFileError({
              reason: applied.reason,
              operation: "apply",
              path: "config/app.env",
              remediation: applied.remediation,
            }),
          ),
    remove: () => Effect.succeed({ entries: [] }),
    status: Effect.succeed([]),
    adopt: () => Effect.void,
    release: () => Effect.void,
  });

const failureOf = async (effect: Effect.Effect<unknown, ManagedFileError, never>) => {
  const exit = await Effect.runPromiseExit(effect);
  if (!Exit.isFailure(exit)) throw new Error("Expected a failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  if (!(error instanceof ManagedFileError)) throw error;
  return error;
};

const twoFilePlan = () =>
  planWith({
    appserver: service("appserver", { file: ".env", values: { A: "1" } }),
    worker: service("worker", { file: "config/app.env", values: { B: "2" } }),
  });

test.each([
  ["a planned write", failingManagedFileService("create"), "Resources were left in place."],
  [
    "a failed apply after only skips",
    failingManagedFileService("skip-unchanged"),
    "No app resources changed.",
  ],
  [
    "a completed apply with only skips",
    scriptedManagedFileService("skip-unchanged", { action: "skip-unchanged" }),
    "No app resources changed.",
  ],
] as const)("a failure after %s reports the attempt honestly", async (_label, managedFile, expected) => {
  // Given an activation that fails after the dotenv step.
  const warnings = makeCommandWarnings({ failureNotices: true });
  const later = new ManagedFileError({
    reason: "io",
    operation: "apply",
    remediation: "A later step failed.",
  });
  const failed = reconcileDotenvFiles(twoFilePlan()).pipe(
    Effect.provideService(ManagedFileService, managedFile),
    Effect.andThen(Effect.fail(later)),
  );
  // When the failure notice is built for the operation.
  const exit = await Effect.runPromiseExit(
    withIncompleteStartNotice(failed, { verb: "start" }).pipe(
      Effect.provideService(CommandWarnings, warnings),
      Effect.scoped,
    ),
  );
  // Then the notice matches what was actually attempted.
  expect(Exit.isFailure(exit)).toBe(true);
  const notices = await Effect.runPromise(warnings.failureNotices);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain(expected);
});

test("re-words a generic decode failure for the dotenv file it was writing", async () => {
  // Given a managed-file service that finds the dotenv file is not UTF-8 text.
  const exit = await Effect.runPromiseExit(
    reconcileDotenvFiles(twoFilePlan()).pipe(
      Effect.provideService(ManagedFileService, failingManagedFileService("create", "decode")),
    ),
  );
  // Then the engine's remediation names the dotenv contract, not the package default.
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("Expected a failure");
  const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
  expect(error).toMatchObject({
    _tag: "ManagedFileError",
    reason: "decode",
    remediation: expect.stringContaining("Lando only edits UTF-8 dotenv files."),
  });
});

test("keeps the managed-file retry advice for a compare-and-swap conflict", async () => {
  // Given a conflict raised after the file changed under the writer.
  const remediation = "config/app.env changed while Lando was updating it; run the command again.";
  const error = await failureOf(
    reconcileDotenvFiles(twoFilePlan()).pipe(
      Effect.provideService(ManagedFileService, failingManagedFileService("create", "conflict", remediation)),
    ),
  );
  // Then the engine does not substitute its own marker advice.
  expect(error).toMatchObject({ reason: "conflict", remediation });
});

test("keeps the managed-file newer-ledger advice for an io failure", async () => {
  // Given a ledger written by a newer Lando.
  const remediation =
    "This ledger was written by a newer Lando. Upgrade Lando to the version that wrote it, then run the command again.";
  const error = await failureOf(
    reconcileDotenvFiles(twoFilePlan()).pipe(
      Effect.provideService(ManagedFileService, failingManagedFileService("create", "io", remediation)),
    ),
  );
  expect(error).toMatchObject({ reason: "io", remediation });
});

test.each([
  [
    "apply writes after the preview saw no change",
    scriptedManagedFileService("skip-unchanged", { action: "create" }),
  ],
  [
    "apply fails after the preview saw no change",
    scriptedManagedFileService("skip-unchanged", {
      reason: "conflict",
      remediation: "The file changed while Lando was updating it; run the command again.",
    }),
  ],
] as const)("%s reports the attempt honestly", async (_label, service) => {
  // Given a later failure after the dotenv step may have written.
  const warnings = makeCommandWarnings({ failureNotices: true });
  const later = new ManagedFileError({
    reason: "io",
    operation: "apply",
    remediation: "A later step failed.",
  });
  const exit = await Effect.runPromiseExit(
    withIncompleteStartNotice(
      reconcileDotenvFiles(twoFilePlan()).pipe(
        Effect.provideService(ManagedFileService, service),
        Effect.andThen(Effect.fail(later)),
      ),
      { verb: "start" },
    ).pipe(Effect.provideService(CommandWarnings, warnings), Effect.scoped),
  );
  // Then the narration matches what was attempted: a committed write is reported,
  // a refusal or a failed apply that never wrote keeps the no-change notice.
  expect(Exit.isFailure(exit)).toBe(true);
  const notices = await Effect.runPromise(warnings.failureNotices);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain(
    _label === "apply writes after the preview saw no change"
      ? "Resources were left in place."
      : "No app resources changed.",
  );
});

test("reports a committed first file and marks the attempt when a later file fails", async () => {
  // Given a service whose first file writes and whose second file fails.
  const warnings = makeCommandWarnings({ failureNotices: true });
  const events: Array<LandoEvent> = [];
  const partial = ManagedFileService.of({
    plan: (files) =>
      Effect.succeed({
        entries: files.map((file) => ({
          id: file.id,
          path: file.path,
          action: file.path === ".env" ? ("create" as const) : ("skip-unchanged" as const),
        })),
      }),
    apply: (files) =>
      files[0]?.path === ".env"
        ? Effect.succeed({
            entries: [{ id: files[0].id, path: files[0].path, action: "create" as const }],
          })
        : Effect.fail(
            new ManagedFileError({
              reason: "conflict",
              operation: "apply",
              path: "config/app.env",
              remediation: "config/app.env changed while Lando was updating it; run the command again.",
            }),
          ),
    remove: () => Effect.succeed({ entries: [] }),
    status: Effect.succeed([]),
    adopt: () => Effect.void,
    release: () => Effect.void,
  });
  // When the two-file reconciliation runs and then a later step fails.
  const exit = await Effect.runPromiseExit(
    withIncompleteStartNotice(
      reconcileDotenvFiles(twoFilePlan()).pipe(
        Effect.provideService(ManagedFileService, partial),
        Effect.andThen(
          Effect.fail(new ManagedFileError({ reason: "io", operation: "apply", remediation: "later" })),
        ),
      ),
      { verb: "start" },
    ).pipe(
      Effect.provideService(CommandWarnings, warnings),
      Effect.provideService(
        EventService,
        EventService.of({
          publish: (event) => Effect.sync(() => void events.push(event)),
          subscribe: () => Stream.die("unused subscription"),
          subscribeQueue: Effect.die("unused queue"),
          waitFor: () => Effect.never,
          subscribeWithHistory: () => Effect.never,
          waitForAny: () => Effect.never,
          query: () => Effect.succeed([]),
        }),
      ),
      Effect.scoped,
    ),
  );
  // Then the committed file is reported and the narration admits the write.
  expect(Exit.isFailure(exit)).toBe(true);
  expect(events.flatMap((event) => (event._tag === "message.info" ? [event.body] : []))).toEqual([
    "Lando created .env with its settings block.",
  ]);
  const notices = await Effect.runPromise(warnings.failureNotices);
  expect(notices[0]).toContain("Resources were left in place.");
});

test("a malformed first file keeps the no-change notice", async () => {
  // Given a plan whose only file is refused before any write.
  const warnings = makeCommandWarnings({ failureNotices: true });
  const malformed = ManagedFileService.of({
    plan: (files) =>
      Effect.succeed({
        entries: files.map((file) => ({ id: file.id, path: file.path, action: "conflict" as const })),
      }),
    apply: () =>
      Effect.fail(
        new ManagedFileError({
          reason: "conflict",
          operation: "apply",
          path: ".env",
          remediation: "The Lando block markers in .env are incomplete or duplicated.",
        }),
      ),
    remove: () => Effect.succeed({ entries: [] }),
    status: Effect.succeed([]),
    adopt: () => Effect.void,
    release: () => Effect.void,
  });
  const exit = await Effect.runPromiseExit(
    withIncompleteStartNotice(
      reconcileDotenvFiles(twoFilePlan()).pipe(Effect.provideService(ManagedFileService, malformed)),
      { verb: "start" },
    ).pipe(Effect.provideService(CommandWarnings, warnings), Effect.scoped),
  );
  // Then nothing was marked, so the narration says no resources changed.
  expect(Exit.isFailure(exit)).toBe(true);
  const notices = await Effect.runPromise(warnings.failureNotices);
  expect(notices[0]).toContain("No app resources changed.");
});

const pathFailureService = (path: string) =>
  ManagedFileService.of({
    plan: (files) =>
      Effect.succeed({
        entries: files.map((file) => ({ id: file.id, path: file.path, action: "create" as const })),
      }),
    apply: () =>
      Effect.fail(
        new ManagedFileError({
          reason: "path",
          operation: "apply",
          path,
          remediation: "Managed-file paths must stay inside the resolved base (app root).",
        }),
      ),
    remove: () => Effect.succeed({ entries: [] }),
    status: Effect.succeed([]),
    adopt: () => Effect.void,
    release: () => Effect.void,
  });

test.each([
  [".env", "dotenv.file (.env)"],
  [".env.example", "dotenv.seed (.env.example)"],
] as const)("names %s in its path failure", async (path, expected) => {
  // Given a path failure on the destination or on the seed.
  const error = await failureOf(
    reconcileDotenvFiles(
      planWith({
        appserver: service("appserver", { file: ".env", seed: ".env.example", values: { A: "1" } }),
      }),
    ).pipe(Effect.provideService(ManagedFileService, pathFailureService(path))),
  );
  // Then the remediation names the failing declaration and not the other one.
  expect(error).toMatchObject({ reason: "path", path });
  expect(error.remediation).toContain(expected);
  expect(error.remediation).not.toContain(path === ".env" ? "dotenv.seed" : "dotenv.file");
});

test("retires a block the plan no longer declares", async () => {
  // Given an applied plan that declared a dotenv file and a new plan without it.
  const store = await Effect.runPromise(makeTestManagedFileStore({ base }));
  const events: Array<LandoEvent> = [];
  store.seed(".env", "USER=1\n");
  const applied = planWith({ appserver: service("appserver", { file: ".env", values: { A: "1" } }) });
  const current = planWith({ appserver: service("appserver") });
  await run(reconcileDotenvFiles(applied), { store, events });
  expect(store.read(".env")).toContain("# >>> lando:dotenv >>>");
  events.length = 0;
  // When the declaration is gone.
  await run(reconcileDotenvFiles(current, applied), { store, events });
  // Then the block is removed, the user's line survives, and the removal is reported.
  expect(store.read(".env")).toBe("USER=1\n");
  expect(events.flatMap((event) => (event._tag === "message.info" ? [event.body] : []))).toEqual([
    "Lando removed its settings block from .env.",
  ]);
});

test("retires the old file when a declaration moves to another file", async () => {
  const store = await Effect.runPromise(makeTestManagedFileStore({ base }));
  store.seed(".env", "USER=1\n");
  const applied = planWith({ appserver: service("appserver", { file: ".env", values: { A: "1" } }) });
  const current = planWith({
    appserver: service("appserver", { file: "config/app.env", values: { A: "1" } }),
  });
  await run(reconcileDotenvFiles(applied), { store });
  await run(reconcileDotenvFiles(current, applied), { store });
  expect(store.read(".env")).toBe("USER=1\n");
  expect(store.read("config/app.env")).toContain("# >>> lando:dotenv >>>");
});

test("does not retire anything without an applied plan", async () => {
  const store = await Effect.runPromise(makeTestManagedFileStore({ base }));
  store.seed(".env", "USER=1\n");
  const applied = planWith({ appserver: service("appserver", { file: ".env", values: { A: "1" } }) });
  await run(reconcileDotenvFiles(applied), { store });
  const written = store.read(".env");
  // When an app whose file already holds a block is planned with no applied record.
  await run(reconcileDotenvFiles(planWith({ appserver: service("appserver") })), { store });
  expect(store.read(".env")).toBe(written);
});

const removedMessages = (events: ReadonlyArray<LandoEvent>): ReadonlyArray<string> =>
  events
    .flatMap(
      (event): ReadonlyArray<string> =>
        event._tag === "message.info" && typeof event.body === "string" ? [event.body] : [],
    )
    .filter((body) => body.startsWith("Lando removed its settings block"));

test("a case-renamed declaration retires the old file on a case-sensitive host", async () => {
  // Given an applied plan that declared .env and a plan that now declares .ENV,
  // where .ENV is a distinct path that does not exist yet.
  const store = await Effect.runPromise(makeTestManagedFileStore({ base }));
  store.seed(".env", "USER=1\n");
  const events: Array<LandoEvent> = [];
  const applied = planWith({ appserver: service("appserver", { file: ".env", values: { A: "1" } }) });
  const current = planWith({ appserver: service("appserver", { file: ".ENV", values: { A: "1" } }) });
  await run(reconcileDotenvFiles(applied), { store, events });
  events.length = 0;
  // When the declaration moves to the other spelling.
  await run(reconcileDotenvFiles(current, applied), {
    store,
    events,
    fileSystem: fileSystemWithStats([join(base, ".env")], {
      [join(base, ".env")]: { dev: 1, ino: 42 },
    }),
  });
  // Then the old file loses its block and the new one gains it.
  expect(store.read(".env")).toBe("USER=1\n");
  expect(store.read(".ENV")).toContain("# >>> lando:dotenv >>>");
  expect(removedMessages(events)).toEqual(["Lando removed its settings block from .env."]);
});

test.each([
  ["the same device and inode", { dev: 1, ino: 42 }, { dev: 1, ino: 42 }, false],
  ["distinct inodes", { dev: 1, ino: 42 }, { dev: 1, ino: 43 }, true],
  ["inode 0, as Windows reports", { dev: 0, ino: 0 }, { dev: 0, ino: 0 }, false],
] as const)("a case-renamed declaration sharing %s", async (_label, left, right, retires) => {
  // Given both spellings exist and the host reports these identities.
  const store = await Effect.runPromise(makeTestManagedFileStore({ base }));
  store.seed(".env", "USER=1\n");
  const events: Array<LandoEvent> = [];
  const applied = planWith({ appserver: service("appserver", { file: ".env", values: { A: "1" } }) });
  const current = planWith({ appserver: service("appserver", { file: ".ENV", values: { A: "1" } }) });
  await run(reconcileDotenvFiles(applied), { store, events });
  const written = store.read(".env");
  events.length = 0;
  // When the declaration moves to the other spelling.
  await run(reconcileDotenvFiles(current, applied), {
    store,
    events,
    fileSystem: fileSystemWithStats([join(base, ".env"), join(base, ".ENV")], {
      [join(base, ".env")]: left,
      [join(base, ".ENV")]: right,
    }),
  });
  // Then the block is retired only when the host proves a distinct file.
  expect(store.read(".env")).toBe(retires ? "USER=1\n" : written);
  expect(store.read(".ENV")).toContain("# >>> lando:dotenv >>>");
  expect(removedMessages(events).length).toBe(retires ? 1 : 0);
});
