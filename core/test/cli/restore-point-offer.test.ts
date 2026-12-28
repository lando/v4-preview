import { expect, test } from "bun:test";
import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { ContinueCommand } from "@lando/engine/operations/upgrade-restore-remediation";
import { CommandWarnings, makeCommandWarnings } from "@lando/engine/services/command-warnings";
import {
  EventCommandExecutor,
  type EventCommandExecutorInput,
} from "@lando/engine/services/event-command-executor";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { ProviderUnavailableError, ServiceDataVersionError } from "@lando/sdk/errors";
import type { SnapshotFilter, StartAppResult } from "@lando/sdk/schema";
import {
  DataMover,
  EventService,
  InteractionService,
  type LandoEvent,
  RuntimeCwd,
} from "@lando/sdk/services";
import { Cause, Effect, Exit, Layer } from "effect";
import { withRestorePointOffer } from "../../src/cli/restore-point-offer";
import { makeTestInteractionService } from "../../src/testing/interaction";

const refusal = (service = "db", restorePoint: { readonly id: string } | null = { id: "old-data" }) =>
  new ServiceDataVersionError({
    app: "shop",
    service,
    providerId: "lando",
    image: "mysql:8.0",
    dataVersion: {
      service,
      evidence: "record",
      direction: "downgrade",
      dataVersion: "8.4",
      imageVersion: "8.0",
    } as ServiceDataVersionError["dataVersion"],
    message: `MySQL 8.0 cannot open the data of ${service}.`,
    remediation: "Go back or keep the data.",
    ...(restorePoint === null
      ? {}
      : {
          restorePoint: {
            ...restorePoint,
            createdAt: "2024-12-22T14:03:00.000Z",
            label: "MySQL",
            series: "8.0",
            command: `lando start --restore-point ${restorePoint.id}`,
          },
        }),
  });

type Attempt = Effect.Effect<Pick<StartAppResult, "dataVersionChanges">, unknown>;

/** Runs a command whose attempts end as listed, and records what it asked, restored, and said. */
const offer = async (input: {
  readonly attempts: readonly Attempt[];
  readonly flags?: Record<string, unknown>;
  /** Undefined: nobody can answer. */
  readonly answers?: ReadonlyArray<"accepted" | "declined">;
  readonly hostIo?: "cli";
  readonly restore?:
    | Effect.Effect<unknown, unknown>
    | ((service: unknown) => Effect.Effect<unknown, unknown>);
  /** The service each known snapshot was taken from. */
  readonly snapshots?: Readonly<Record<string, string>>;
}) => {
  const questions: string[] = [];
  const restores: EventCommandExecutorInput[] = [];
  const events: LandoEvent[] = [];
  const reruns: unknown[] = [];
  const answers = [...(input.answers ?? [])];
  const warnings = makeCommandWarnings({ failureNotices: true });
  let attempt = 0;
  const layer = Layer.mergeAll(
    Layer.succeed(CommandWarnings, warnings),
    Layer.succeed(RuntimeCwd, "/app"),
    Layer.succeed(ConfirmationPrompt, {
      canPresent: input.answers !== undefined,
      confirm: ({ message }) => {
        questions.push(message);
        return Effect.succeed(answers.shift() ?? "declined");
      },
    }),
    Layer.succeed(EventService, {
      publish: (event: LandoEvent) => Effect.sync(() => void events.push(event)),
    } as never),
    Layer.succeed(DataMover, {
      listSnapshots: ({ id = "" }: SnapshotFilter) => {
        const service = input.snapshots?.[id];
        return Effect.succeed(service === undefined ? [] : [{ id, metadata: { service } }]);
      },
    } as never),
    Layer.succeed(EventCommandExecutor, {
      run: (request: EventCommandExecutorInput) => {
        restores.push(request);
        const { restore } = input;
        return (
          (typeof restore === "function" ? restore(request.flags.service) : restore) ??
          Effect.succeed({
            exitCode: 0,
            stdout: "",
            stderr: "",
            value: {
              recoverySnapshotId: `undo-${request.flags.service}`,
              undoPrerequisite: { command: "lando app:config:set services.db.type mysql:8.4" },
            },
          })
        );
      },
    } as never),
  );
  const exit = await Effect.runPromiseExit(
    withRestorePointOffer(
      { flags: input.flags ?? {}, ...(input.hostIo === undefined ? {} : { hostIo: input.hostIo }) },
      Effect.gen(function* () {
        reruns.push(yield* ContinueCommand);
        const next = input.attempts[attempt];
        attempt += 1;
        if (next === undefined) return yield* Effect.die("unexpected attempt");
        return yield* next;
      }),
      { verb: "restart", services: ["db"] },
    ).pipe(Effect.provide(layer)) as Effect.Effect<Pick<StartAppResult, "dataVersionChanges">, unknown>,
  );
  return {
    exit,
    failure: Exit.isFailure(exit) ? failureOutcomeFromCause(exit.cause) : undefined,
    questions,
    restored: restores.map(({ command, flags, args, returnValue }) => ({
      command,
      flags,
      args,
      returnValue,
    })),
    attempts: attempt,
    reruns,
    infos: events.flatMap((event) => (event._tag === "message.info" ? [event.body] : [])),
    warnings: events.filter((event) => event._tag === "message.warn"),
    notices: await Effect.runPromise(warnings.failureNotices),
  };
};

const started: Attempt = Effect.succeed({});
const refused = (...args: Parameters<typeof refusal>): Attempt => Effect.fail(refusal(...args));
const restoreOf = (service: string, snapshot: string) => ({
  command: "db:restore",
  flags: { service, yes: true, "any-series": true },
  args: { snapshot },
  returnValue: true as const,
});

test("yes goes back to the restore point, then runs the same command again", async () => {
  const run = await offer({ attempts: [refused(), started], answers: ["accepted"] });
  expect(run.questions).toEqual([
    "db holds MySQL 8.4 data, which 8.0 can't open. Go back to the restore point from Dec 22, 2024, 14:03? Changes made since then are saved as an undo point.",
  ]);
  expect(run.restored).toEqual([restoreOf("db", "old-data")]);
  expect(run.attempts).toBe(2);
  const rerun = { verb: "restart", services: ["db"], restorePoints: [] };
  expect(run.reruns).toEqual([rerun, rerun]);
  expect(run.exit).toMatchObject({
    value: { dataVersionChanges: [{ service: "db", from: "8.4", to: "8.0", restorePoint: "undo-db" }] },
  });
  expect(run.infos).toEqual([
    "db is back on the MySQL 8.0 restore point from Dec 22, 2024, 14:03. The 8.4 data is saved as undo point undo-db. To return to it, run `lando app:config:set services.db.type mysql:8.4`, then `lando db:restore undo-db --service db`, then `lando start`.",
  ]);
  expect(run.notices).toEqual([]);
});

test.each([
  ["no", { answers: ["declined"] }, 1],
  ["nobody to ask", {}, 0],
  ["nobody to ask, with --yes", { flags: { yes: true } }, 0],
  ["no, with --yes", { answers: ["declined"], flags: { yes: true } }, 1],
  ["machine output", { answers: ["accepted"], hostIo: "cli", flags: { format: "json" } }, 0],
  ["--no-interactive", { answers: ["accepted"], flags: { "no-interactive": true } }, 0],
] as const)("%s keeps the original refusal and changes nothing", async (_title, input, asked) => {
  const original = refusal();
  const run = await offer({ attempts: [Effect.fail(original)], ...input });
  expect(run.failure?.error).toBe(original);
  expect(run.questions).toHaveLength(asked);
  expect(run.restored).toEqual([]);
  expect(run.attempts).toBe(1);
});

test("--restore-point answers in advance", async () => {
  const run = await offer({
    attempts: [refused(), started],
    flags: { "restore-point": ["old-data"] },
  });
  expect(run.reruns).toMatchObject([{ restorePoints: ["old-data"] }, { restorePoints: [] }]);
  expect(run.questions).toEqual([]);
  expect(run.restored).toEqual([restoreOf("db", "old-data")]);
  expect(Exit.isSuccess(run.exit)).toBe(true);
  expect(run.warnings).toEqual([]);
});

test("another id than the offered one is refused without asking or restoring", async () => {
  const run = await offer({
    attempts: [refused()],
    flags: { "restore-point": ["typo"] },
    answers: ["accepted"],
  });
  expect(run.failure?.error).toMatchObject({
    _tag: "ServiceDataVersionError",
    message: refusal().message,
    restorePoint: { id: "old-data" },
    remediation: "typo can't take db back to version 8.0. Go back or keep the data.",
  });
  expect(run.questions).toEqual([]);
  expect(run.restored).toEqual([]);
});

test("an id nobody needed leaves the command successful and says how to use it", async () => {
  const run = await offer({ attempts: [started], flags: { "restore-point": ["old-data"] } });
  expect(Exit.isSuccess(run.exit)).toBe(true);
  expect(run.restored).toEqual([]);
  expect(run.warnings).toMatchObject([
    {
      code: "LANDO_RESTORE_POINT_NOT_NEEDED",
      body: "Restore point old-data was not needed, so Lando did not use it.",
      remediation: "To replace the current data with it anyway, run `lando db:restore old-data`.",
    },
  ]);
});

test("each of two databases is offered its own restore point", async () => {
  const run = await offer({
    attempts: [refused(), refused("audit", { id: "old-audit" }), started],
    answers: ["accepted", "accepted"],
  });
  expect(run.restored).toEqual([restoreOf("db", "old-data"), restoreOf("audit", "old-audit")]);
  expect(run.exit).toMatchObject({
    value: { dataVersionChanges: [{ service: "db" }, { service: "audit" }] },
  });
});

test("a database that is refused again after going back is not offered twice", async () => {
  const run = await offer({
    attempts: [refused(), refused()],
    answers: ["accepted", "accepted"],
  });
  expect(run.questions).toHaveLength(1);
  expect(run.restored).toHaveLength(1);
  expect(run.failure?.error).toMatchObject({ _tag: "ServiceDataVersionError", service: "db" });
  expect(run.failure?.failureContext).toEqual({ undoPoints: ["undo-db"] });
  expect(run.notices).toEqual([expect.stringContaining("db went back to its restore point.")]);
  expect(run.notices.join()).not.toContain("No app resources changed");
});

test("a restore that fails still names what an earlier database went back from", async () => {
  const run = await offer({
    attempts: [refused(), refused("audit", { id: "old-audit" })],
    answers: ["accepted", "accepted"],
    restore: (service) =>
      service === "db"
        ? Effect.succeed({ value: { recoverySnapshotId: "undo-db" } })
        : Effect.fail("full disk"),
  });
  expect(run.failure?.error).toBe("full disk");
  expect(run.failure?.failureContext).toEqual({ undoPoints: ["undo-db"] });
});

test("an id of another database is not blamed, and waits for its own refusal", async () => {
  const input = {
    flags: { "restore-point": ["old-audit"] },
    snapshots: { "old-audit": "audit", "old-data": "db" },
  };
  const original = refusal();
  const alone = await offer({ ...input, attempts: [Effect.fail(original)] });
  expect(alone.failure?.error).toBe(original);
  expect(alone.restored).toEqual([]);

  const both = await offer({
    ...input,
    attempts: [refused(), refused("audit", { id: "old-audit" }), started],
    answers: ["accepted"],
  });
  expect(both.questions).toHaveLength(1);
  expect(both.restored).toEqual([restoreOf("db", "old-data"), restoreOf("audit", "old-audit")]);

  const typo = await offer({
    ...input,
    flags: { "restore-point": ["old-audit", "typo"] },
    attempts: [refused()],
  });
  expect(typo.failure?.error).toMatchObject({
    remediation: expect.stringMatching(/^typo can't take db back/u),
  });
});

test("an id is not called wrong when the snapshots could not be listed", async () => {
  const unlisted = new ServiceDataVersionError({
    ...refusal("db", null),
    message: "refused",
    cause: "unreadable",
  });
  const run = await offer({ attempts: [Effect.fail(unlisted)], flags: { "restore-point": ["old-data"] } });
  expect(run.failure?.error).toBe(unlisted);
});

test("a database whose Dockerfile selects the version is told to edit it to undo", async () => {
  const run = await offer({
    attempts: [refused(), started],
    answers: ["accepted"],
    restore: Effect.succeed({
      value: { recoverySnapshotId: "undo-db", undoPrerequisite: { series: "8.4" } },
    }),
  });
  expect(run.infos[0]).toEndWith(
    "To return to it, select MySQL 8.4 in the Dockerfile of db, then run `lando db:restore undo-db --service db --any-series`, then `lando start`.",
  );
});

test("a restore that fails is the failure the user sees", async () => {
  const failure = new ProviderUnavailableError({
    providerId: "lando",
    operation: "restoreVolume",
    message: "The disk filled up.",
    remediation: "Free disk space.",
  });
  const run = await offer({
    attempts: [refused()],
    answers: ["accepted"],
    restore: Effect.fail(failure),
  });
  expect(run.failure?.error).toBe(failure);
  expect(run.attempts).toBe(1);
  expect(run.notices).toEqual([]);
});

test("cancelling the restore stays a cancel", async () => {
  const run = await offer({ attempts: [refused()], answers: ["accepted"], restore: Effect.interrupt });
  expect(Exit.isFailure(run.exit) && Cause.hasInterruptsOnly(run.exit.cause)).toBe(true);
  expect(run.attempts).toBe(1);
});

test("a refusal beside another failure is shown whole instead of offering anything", async () => {
  const run = await offer({
    attempts: [
      Effect.failCause(
        Cause.fromReasons<unknown>([Cause.makeFailReason(refusal()), Cause.makeFailReason("other")]),
      ),
    ],
    answers: ["accepted"],
  });
  expect(run.questions).toEqual([]);
  expect(run.failure?.additionalErrors).toHaveLength(1);
});

test("a refusal without a restore point is not a question", async () => {
  const run = await offer({ attempts: [refused("db", null)], answers: ["accepted"] });
  expect(run.questions).toEqual([]);
  expect(run.failure?.error).toMatchObject({ _tag: "ServiceDataVersionError" });
});

test("a terminal asks through the interaction service", async () => {
  const interaction = makeTestInteractionService({ answers: { confirm: "false" } });
  const exit = await Effect.runPromiseExit(
    withRestorePointOffer({ flags: {} }, Effect.fail(refusal()), { verb: "start" }).pipe(
      Effect.provideService(
        InteractionService,
        InteractionService.of({ ...interaction.service, isInteractive: Effect.succeed(true) }),
      ),
      Effect.provideService(EventCommandExecutor, {} as never),
      Effect.provideService(EventService, { publish: () => Effect.void } as never),
      Effect.provideService(RuntimeCwd, "/"),
    ) as Effect.Effect<unknown, unknown>,
  );
  expect(Exit.isFailure(exit)).toBe(true);
  expect(interaction.transcript()[0]?.message).toStartWith("db holds MySQL 8.4 data");
});
