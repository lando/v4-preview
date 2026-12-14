import { afterEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { AbsolutePath, appIdentityKey } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Deferred, Effect, Fiber, Layer, Ref } from "effect";

import { withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import { EventPublicationObserver, layer as eventLayer } from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { readTemplateRunInventory, withTemplateRunJournal } from "../../src/template-run/journal.ts";
import type {
  Checkpoint,
  DriftEvidence,
  RunInputs,
  RunRequest,
  TemplateRunJournal,
} from "../../src/template-run/journal-state.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

const fixture = async (access = PrivateFileAccessService.layer) => {
  const temporary = await mkdtemp(join(tmpdir(), "lando-template-run-"));
  roots.push(temporary);
  const root = await realpath(temporary);
  const data = join(root, "data");
  const paths = makeLandoPaths({ userDataRoot: data });
  const layer = Layer.mergeAll(Layer.succeed(PathsService, paths), access, layerAt(paths.roots), eventLayer);
  const destination = join(root, "project");
  const at = <A, E>(body: Parameters<typeof withTemplateRunJournal<A, E, never>>[1], path = destination) =>
    withTemplateRunJournal(path, body);
  const run = <A, E>(body: Parameters<typeof at<A, E>>[0], path = destination) =>
    Effect.runPromise(at(body, path).pipe(Effect.provide(layer)));
  const path = join(data, "template-runs", appIdentityKey("owner", destination), "journal.json");
  return { root, destination, path, layer, at, run };
};

const inputs: RunInputs = {
  templateDigest: sha256Hex("synthetic-template"),
  planDigest: sha256Hex("synthetic-plan"),
  answerDigest: sha256Hex("synthetic-answers"),
  mode: "new",
};
const resume = { kind: "resume", inputs } as const;
const abort = { kind: "abort" } as const;
const checkpoint = (ref: string): Checkpoint => ({
  ref,
  modes: { "tool.sh": 0o755 },
  emptyDirectories: ["empty"],
});
const createdVolume = { kind: "volume", ref: "volume-proof" } as const;
type Handle = Parameters<Parameters<typeof withTemplateRunJournal>[1]>[0];
type Next = Effect.Success<ReturnType<Handle["next"]>>;

const action = <Kind extends Next["kind"]>(actual: Next, kind: Kind): Extract<Next, { kind: Kind }> => {
  if (actual.kind !== kind) throw new Error(`Expected ${kind}, received ${actual.kind}`);
  return actual as Extract<Next, { kind: Kind }>;
};

const claimStep = Effect.fnUntraced(function* (journal: Handle, id: string, ref: string, keepFailed = false) {
  const preview = action(yield* journal.next(resume), "checkpoint");
  expect(preview.step.id).toBe(id);
  return action(
    yield* journal.next({
      ...resume,
      keepFailed,
      checkpoint: { observed: preview.observed, step: id, value: checkpoint(ref) },
    }),
    "execute-step",
  );
});

const evidence = (
  preview: Extract<Next, { kind: "recovery-blocked" }>,
  drift: DriftEvidence["drift"] = "unchanged",
): DriftEvidence => ({ observed: preview.observed, action: preview.recovery.kind, drift });

const failedRun = Effect.fnUntraced(function* (journal: Handle, keepFailed = false) {
  yield* journal.start({ inputs, steps: [{ id: "only" }] });
  const step = yield* claimStep(journal, "only", "original", keepFailed);
  return yield* journal.settle(step.token, { kind: "step-failed", exitCode: 17 });
});

test("canonical aliases compete for one owner-only journal before a destination exists", async () => {
  const { root, destination, path, run } = await fixture();
  const alias = join(root, "alias");
  await symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
  const start = (journal: Handle) => journal.start({ inputs, steps: [] });
  const results = await Promise.allSettled([run(start), run(start, join(alias, "project"))]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results).toContainEqual(
    expect.objectContaining({
      status: "rejected",
      reason: expect.objectContaining({ _tag: "TemplateRunStateError" }),
    }),
  );
  const existing = await run((journal) => journal.read, join(alias, "project"));
  expect(existing).toMatchObject({ destination, inputs, state: { phase: "planned" } });
  if (existing === null) throw new Error("Expected a journal to be present");
  expect(await readFile(path, "utf8")).not.toContain("synthetic-answers");
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
  const other = await run((journal) => journal.start(existing), join(root, "other"));
  expect(other).toMatchObject({ destination: join(root, "other") });
  expect(other.runId).not.toBe(existing.runId);
});

test("the journal rejects bad plans, stale checkpoints and wrong receipts", async () => {
  const { run, path } = await fixture();
  const escaped = await run(Effect.succeed);
  await expect(Effect.runPromise(escaped.next(resume))).rejects.toMatchObject({
    _tag: "TemplateRunStateError",
  });
  await expect(
    run((journal) =>
      journal.start({
        inputs,
        steps: [{ id: "duplicate" }, { id: "duplicate" }],
      }),
    ),
  ).rejects.toMatchObject({ _tag: "StateStoreError" });
  expect(await Bun.file(path).exists()).toBe(false);

  await run((journal) =>
    Effect.gen(function* () {
      const planned = yield* journal.start({ inputs, steps: [{ id: "only" }] });
      for (const different of [
        { ...inputs, answerDigest: sha256Hex("other answer") },
        { ...inputs, planDigest: sha256Hex("other plan") },
        { ...inputs, templateDigest: sha256Hex("other template") },
        { ...inputs, mode: "add" as const },
      ]) {
        expect(yield* journal.next({ ...resume, inputs: different })).toEqual({ kind: "inputs-changed" });
      }
      const stale = yield* Effect.result(
        journal.next({
          ...resume,
          checkpoint: {
            observed: { runId: planned.runId, revision: 1 },
            step: "only",
            value: checkpoint("stale"),
          },
        }),
      );
      expect(stale).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateRunStateError" } });
      const next = yield* claimStep(journal, "only", "first");
      expect(yield* journal.read).toMatchObject({
        state: { phase: "running", checkpoint: checkpoint("first") },
      });
      const wrong = yield* Effect.result(journal.settle(next.token, { kind: "cleaned" }));
      expect(wrong).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateRunStateError" } });
      const duplicate = yield* Effect.result(journal.next(resume));
      expect(duplicate).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateRunStateError" } });
      yield* journal.settle(next.token, { kind: "step-completed", createdPaths: [] });
      const complete = action(yield* journal.next(resume), "cleanup");
      expect(complete.outcome).toBe("completed");
    }),
  );
  expect(await Bun.file(path).exists()).toBe(true);
  await run((journal) =>
    Effect.gen(function* () {
      const cleanup = action(yield* journal.next(resume), "cleanup");
      yield* journal.settle(cleanup.token, { kind: "cleaned" });
    }),
  );
  expect(await Bun.file(path).exists()).toBe(false);
});

test("group restoration rewinds the affected suffix and preserves whole-run resource ownership", async () => {
  const { run } = await fixture();
  await run((journal) =>
    Effect.gen(function* () {
      yield* journal.start({
        inputs,
        steps: [
          { id: "prefix" },
          { id: "group-one", group: "together" },
          { id: "intervening" },
          { id: "group-two", group: "together" },
        ],
      });
      for (const id of ["prefix", "group-one", "intervening"]) {
        const step = yield* claimStep(journal, id, id);
        yield* journal.settle(step.token, {
          kind: "step-completed",
          createdPaths: [`${id}.txt`],
          ...(id === "group-one" ? { ownedResources: [createdVolume] } : {}),
        });
      }
      const step = yield* claimStep(journal, "group-two", "failure");
      expect(yield* journal.settle(step.token, { kind: "step-failed", exitCode: 17 })).toMatchObject({
        state: { phase: "failed-pending", failure: { reason: "step", exitCode: 17 } },
      });
      const preview = action(yield* journal.next(resume), "recovery-blocked");
      expect(preview.recovery).toEqual({
        kind: "restore-step",
        rewindTo: 1,
        checkpoint: checkpoint("group-one"),
      });
      const restore = action(yield* journal.next({ ...resume, evidence: evidence(preview) }), "restore-step");
      const restored = yield* journal.settle(restore.token, {
        kind: "restored",
        notRestored: ["ignored", "nested", "ignored"],
      });
      expect(restored).toMatchObject({
        completed: [{ checkpoint: checkpoint("prefix"), createdPaths: ["prefix.txt"] }],
        initial: checkpoint("prefix"),
        ownedResources: [createdVolume],
        notRestored: ["ignored", "nested"],
        state: { phase: "failed-restored", failure: { stepIndex: 3, reason: "step", exitCode: 17 } },
      });
      const retry = action(yield* journal.next(resume), "checkpoint");
      expect(retry.step.id).toBe("group-one");
      const rollback = action(yield* journal.next(abort), "recovery-blocked");
      expect(rollback.recovery).toEqual({
        kind: "restore-run",
        checkpoint: checkpoint("prefix"),
        ownedResources: [createdVolume],
      });
      const restoredRun = action(
        yield* journal.next({ ...abort, evidence: evidence(rollback) }),
        "restore-run",
      );
      expect(
        yield* journal.settle(restoredRun.token, { kind: "restored", notRestored: ["other"] }),
      ).toMatchObject({
        state: { phase: "aborted", receipt: { notRestored: ["other"] } },
      });
      const cleanup = action(yield* journal.next(abort), "cleanup");
      expect(cleanup.outcome).toBe("aborted");
      yield* journal.settle(cleanup.token, { kind: "cleaned" });
      expect(yield* journal.next(abort)).toEqual({ kind: "no-run" });
    }),
  );
});

test("known, missing and stale drift evidence leave a kept failure untouched", async () => {
  const { run, path } = await fixture();
  const kept = await run((journal) => failedRun(journal, true));
  expect(kept).toMatchObject({ state: { phase: "failed-kept", failure: { reason: "step", exitCode: 17 } } });
  const readBefore = await readFile(path);
  const metadata = await stat(path);
  const outsideSession = action(await run((journal) => journal.next(resume)), "recovery-blocked");
  await run((journal) =>
    Effect.gen(function* () {
      const older = action(yield* journal.next(resume), "recovery-blocked");
      const recent = action(yield* journal.next(resume), "recovery-blocked");
      const refusal = yield* journal.next({ ...resume, evidence: evidence(recent, "changed") });
      expect(refusal).toMatchObject({ kind: "recovery-blocked", drift: "changed" });
      const requests: readonly RunRequest[] = [
        resume,
        { ...resume, evidence: evidence(older) },
        { ...resume, evidence: evidence(outsideSession) },
        { ...abort, evidence: evidence(older) },
      ];
      for (const request of requests)
        expect(yield* journal.next(request)).toMatchObject({ kind: "recovery-blocked", drift: "unverified" });
      const abortPreview = action(yield* journal.next(abort), "recovery-blocked");
      expect(yield* journal.next({ ...abort, evidence: evidence(abortPreview, "changed") })).toMatchObject({
        kind: "recovery-blocked",
        drift: "changed",
      });
      const stepPreview = action(yield* journal.next(resume), "recovery-blocked");
      expect(yield* journal.next({ ...resume, evidence: evidence(stepPreview, "unverified") })).toMatchObject(
        {
          kind: "recovery-blocked",
          drift: "unverified",
        },
      );
    }),
  );
  expect(await readFile(path)).toEqual(readBefore);
  expect((await stat(path)).ino).toBe(metadata.ino);
  expect(await run((journal) => journal.read)).toEqual(kept);
  await run((journal) =>
    Effect.gen(function* () {
      const preview = action(yield* journal.next(resume), "recovery-blocked");
      const next = action(yield* journal.next({ ...resume, evidence: evidence(preview) }), "restore-step");
      yield* journal.settle(next.token, { kind: "restored", notRestored: [] });
    }),
  );
});

test("a reopened running step requires drift evidence before issuing interrupted-step recovery", async () => {
  const { at, layer, run } = await fixture();
  await Effect.runPromise(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        at((journal) =>
          Effect.gen(function* () {
            yield* journal.start({ inputs, steps: [{ id: "only" }] });
            yield* claimStep(journal, "only", "before");
            yield* Deferred.succeed(ready, undefined);
            yield* Effect.never;
          }),
        ),
      );
      yield* Deferred.await(ready);
      yield* Fiber.interrupt(holder);
    }).pipe(Effect.provide(layer)),
  );
  await run((journal) =>
    Effect.gen(function* () {
      const preview = action(yield* journal.next(resume), "recovery-blocked");
      expect(yield* journal.read).toMatchObject({ state: { phase: "running" } });
      const next = action(yield* journal.next({ ...resume, evidence: evidence(preview) }), "restore-step");
      expect(next.checkpoint).toEqual(checkpoint("before"));
      expect(yield* journal.read).toMatchObject({
        state: { phase: "restoring-step", failure: { reason: "interrupted" } },
      });
    }),
  );
});

test.each([false, true])(
  "synthetic restoration interruption after external write=%s leaves the same target pending",
  async (afterWrite) => {
    const { at, layer, run } = await fixture();
    await run((journal) => failedRun(journal));
    await Effect.runPromise(
      Effect.gen(function* () {
        const external = yield* Ref.make("dirty");
        const firstClaim = yield* Deferred.make<Extract<Next, { kind: "restore-step" }>>();
        const holder = yield* Effect.forkChild(
          at((journal) =>
            Effect.gen(function* () {
              const preview = action(yield* journal.next(resume), "recovery-blocked");
              const first = action(
                yield* journal.next({ ...resume, evidence: evidence(preview) }),
                "restore-step",
              );
              if (afterWrite) yield* Ref.set(external, first.checkpoint.ref);
              yield* Deferred.succeed(firstClaim, first);
              yield* Effect.never;
            }),
          ),
        );
        const first = yield* Deferred.await(firstClaim);
        yield* Fiber.interrupt(holder);
        expect(yield* Ref.get(external)).toBe(afterWrite ? "original" : "dirty");

        yield* at((journal) =>
          Effect.gen(function* () {
            const preview = action(yield* journal.next(resume), "recovery-blocked");
            expect(yield* journal.read).toMatchObject({ state: { phase: "restoring-step" } });
            const repeated = action(
              yield* journal.next({ ...resume, evidence: evidence(preview) }),
              "restore-step",
            );
            expect(repeated.checkpoint).toEqual(first.checkpoint);
            const stale = yield* Effect.result(
              journal.settle(first.token, { kind: "restored", notRestored: [] }),
            );
            expect(stale).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateRunStateError" } });
            yield* Ref.set(external, repeated.checkpoint.ref);
            yield* journal.settle(repeated.token, { kind: "restored", notRestored: [] });
            expect(yield* journal.next(resume)).toMatchObject({ kind: "checkpoint" });
          }),
        );
        expect(yield* Ref.get(external)).toBe("original");
      }).pipe(Effect.provide(layer)),
    );
  },
);

test("concurrent top-level journal sessions serialize on the app lock", async () => {
  const { at, layer, run } = await fixture();
  await run((journal) => failedRun(journal));
  const contended = Deferred.makeUnsafe<void>();
  await Effect.runPromise(
    Effect.gen(function* () {
      const firstClaimed = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const first = yield* Effect.forkChild(
        at((journal) =>
          Effect.gen(function* () {
            const preview = action(yield* journal.next(resume), "recovery-blocked");
            const next = action(
              yield* journal.next({ ...resume, evidence: evidence(preview) }),
              "restore-step",
            );
            yield* Deferred.succeed(firstClaimed, undefined);
            yield* Deferred.await(releaseFirst);
            yield* journal.settle(next.token, { kind: "restored", notRestored: [] });
          }),
        ),
      );
      yield* Deferred.await(firstClaimed);
      const second = yield* Effect.forkChild(at((journal) => journal.next(resume)));
      yield* Deferred.await(contended);
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(first);
      expect(yield* Fiber.join(second)).toMatchObject({ kind: "checkpoint", step: { id: "only" } });
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(EventPublicationObserver, (event) =>
        event._tag === "lock.wait" && event.resource === "app project"
          ? Deferred.succeed(contended, undefined).pipe(Effect.asVoid)
          : Effect.void,
      ),
    ),
  );
});

test("a journal rejects both live and expired inherited app locks", async () => {
  const { destination, at, layer, run } = await fixture();
  const app = { id: "test-owner", kind: "user", root: destination } as const;
  const nested = at((journal) => journal.start({ inputs, steps: [] })).pipe(Effect.result);
  await Effect.runPromise(
    Effect.gen(function* () {
      const begin = yield* Deferred.make<void>();
      const detached = yield* withAppMutationLock(
        app,
        Effect.gen(function* () {
          expect(yield* nested).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "TemplateRunStateError" },
          });
          return yield* Effect.forkDetach(Deferred.await(begin).pipe(Effect.andThen(nested)));
        }),
      );
      yield* Deferred.succeed(begin, undefined);
      expect(yield* Fiber.join(detached)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "TemplateRunStateError" },
      });
    }).pipe(Effect.provide(layer)),
  );
  expect(await run((journal) => journal.read)).toBeNull();
});

test("contradictory or unsupported journals issue no action and stay intact", async () => {
  const { path, run } = await fixture();
  await run((journal) =>
    Effect.gen(function* () {
      yield* journal.start({
        inputs,
        steps: [
          { id: "first", group: "group" },
          { id: "last", group: "group" },
        ],
      });
      const first = yield* claimStep(journal, "first", "before-first");
      yield* journal.settle(first.token, { kind: "step-completed", createdPaths: [] });
      const last = yield* claimStep(journal, "last", "before-last");
      yield* journal.settle(last.token, { kind: "step-failed" });
      const preview = action(yield* journal.next(resume), "recovery-blocked");
      yield* journal.next({ ...resume, evidence: evidence(preview) });
    }),
  );

  const validBytes = await readFile(path, "utf8");
  const frame = JSON.parse(validBytes) as { version: number; data: TemplateRunJournal };
  const { state } = frame.data;
  if (state.phase !== "restoring-step") throw Error("Expected an interrupted restoration.");
  const payload = `private-marker\n${"x".repeat(4096)}`;
  const cases = [
    {
      ...frame,
      data: { ...frame.data, state: { ...state, target: { index: 1, checkpoint: state.target.checkpoint } } },
    },
    {
      ...frame,
      data: {
        ...frame.data,
        state: { ...state, target: { ...state.target, checkpoint: checkpoint("other") } },
      },
    },
    { ...frame, data: { ...frame.data, state: { ...state, failure: { ...state.failure, stepIndex: 0 } } } },
    { ...frame, data: { ...frame.data, initial: undefined } },
    { ...frame, data: { ...frame.data, completed: [], state: { phase: "ready" } } },
    { ...frame, data: { ...frame.data, state: { phase: "planned" } } },
    { ...frame, data: { ...frame.data, state: { ...state, unexpected: payload } } },
    { ...frame, version: 0 },
  ];
  for (const example of cases) {
    const bytes = JSON.stringify(example);
    await writeFile(path, bytes);
    for (const request of [resume, abort]) {
      const check = await run((journal) => journal.next(request).pipe(Effect.result));
      expect(check).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "StateStoreError",
          reason: example.version === 0 ? "version" : "decode",
          path,
          remediation: expect.stringContaining("restore a known-good copy"),
        },
      });
      if (check._tag !== "Failure") throw Error("Expected journal rejection.");
      expect(check.failure.cause).toBeUndefined();
    }
    expect(await readFile(path, "utf8")).toBe(bytes);
  }

  await writeFile(path, validBytes);
  await run((journal) =>
    Effect.gen(function* () {
      const preview = action(yield* journal.next(resume), "recovery-blocked");
      const repeated = action(
        yield* journal.next({ ...resume, evidence: evidence(preview) }),
        "restore-step",
      );
      expect(repeated).toMatchObject({ rewindTo: 0, checkpoint: checkpoint("before-first") });
      yield* journal.settle(repeated.token, { kind: "restored", notRestored: [] });
      expect(yield* journal.next(resume)).toMatchObject({ kind: "checkpoint", step: { id: "first" } });
    }),
  );
});

test("invalid transitions leave the journal intact and issue no action", async () => {
  const { path, run } = await fixture();
  const readBytes = Effect.promise(() => readFile(path, "utf8"));
  await run((journal) =>
    Effect.gen(function* () {
      yield* journal.start({ inputs, steps: [{ id: "only" }] });
      const planned = yield* readBytes;
      const preview = action(yield* journal.next(resume), "checkpoint");
      const invalid = yield* journal
        .next({
          ...resume,
          checkpoint: { observed: preview.observed, step: "only", value: checkpoint("invalid ref") },
        })
        .pipe(Effect.result);
      expect(invalid).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "decode" },
      });
      expect(yield* readBytes).toBe(planned);
      const noWork = action(yield* journal.next(abort), "restore-run");
      const aborting = yield* readBytes;
      const impossible = yield* journal
        .settle(noWork.token, { kind: "restored", notRestored: ["never-written"] })
        .pipe(Effect.result);
      expect(impossible).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "decode" },
      });
      expect(yield* readBytes).toBe(aborting);
      yield* journal.settle(noWork.token, { kind: "restored", notRestored: [] });
      expect(yield* journal.next(abort)).toMatchObject({ kind: "cleanup", outcome: "aborted" });
    }),
  );
});

test("captures the requested checkpoint under the journal lock before claiming the step", async () => {
  const { destination, path, layer } = await fixture();
  await mkdir(destination);
  await writeFile(join(destination, ".gitignore"), "*.generated\n");
  await writeFile(join(destination, "managed.generated"), "owned bytes");
  await writeFile(join(destination, "user.generated"), "unrelated bytes");
  await Effect.runPromise(
    withTemplateRunJournal(destination, (journal) =>
      Effect.gen(function* () {
        yield* journal.start({ inputs, steps: [{ id: "only" }] });
        const request = action(yield* journal.next(resume), "checkpoint");
        const simulated = yield* Effect.result(journal.captureCheckpoint({ ...request.observed }, []));
        expect(simulated._tag).toBe("Failure");
        const captured = yield* journal.captureCheckpoint(request.observed, ["managed.generated"]);
        expect(captured.checkpoint.ref).toMatch(/^[a-f0-9]{40}$/u);
        expect(captured.checkpoint.modes["managed.generated"]).toBeDefined();
        expect(captured.checkpoint.modes["user.generated"]).toBeUndefined();
        expect(captured.excluded).toEqual(["user.generated"]);
        const repeated = yield* journal.captureCheckpoint(request.observed, ["managed.generated"]);
        expect(repeated).toEqual(captured);

        expect((yield* journal.read)?.revision).toBe(request.observed.revision);
        const claimed = yield* journal.next({
          ...resume,
          checkpoint: { observed: request.observed, step: request.step.id, value: captured.checkpoint },
        });
        expect(claimed.kind).toBe("execute-step");
        expect((yield* Effect.result(journal.captureCheckpoint(request.observed, [])))._tag).toBe("Failure");
      }),
    ).pipe(Effect.provide(layer)),
  );
  expect(await readFile(join(destination, "user.generated"), "utf8")).toBe("unrelated bytes");
  expect((await stat(join(path, "..", "snapshot.git"))).isDirectory()).toBe(true);
});

test.skipIf(process.platform !== "win32")(
  "retries a failed first snapshot ACL without adopting an unknown directory",
  async () => {
    let failed = false;
    const transient = Layer.effect(
      PrivateFileAccessService,
      Effect.gen(function* () {
        const real = yield* PrivateFileAccessService;
        return {
          ...real,
          enforce: async (path: string, kind?: "directory") => {
            if (kind === "directory" && !failed) {
              failed = true;
              throw new Error("fixture ACL timeout before publication");
            }
            return real.enforce(path, kind);
          },
        };
      }),
    ).pipe(Layer.provide(PrivateFileAccessService.layer));
    const { destination, path, layer } = await fixture(transient);
    const snapshot = join(path, "..", "snapshot.git");
    await mkdir(destination);
    await writeFile(join(destination, "file.txt"), "synthetic content");
    await Effect.runPromise(
      withTemplateRunJournal(destination, (journal) =>
        Effect.gen(function* () {
          yield* journal.start({ inputs, steps: [{ id: "only" }] });
          const request = action(yield* journal.next(resume), "checkpoint");
          expect(yield* Effect.result(journal.captureCheckpoint(request.observed, []))).toMatchObject({
            _tag: "Failure",
          });
          const absent = yield* Effect.promise(() =>
            stat(snapshot).then(
              () => false,
              () => true,
            ),
          );
          expect(absent).toBe(true);
          yield* Effect.promise(() => mkdir(snapshot));
          expect(yield* Effect.result(journal.captureCheckpoint(request.observed, []))).toMatchObject({
            _tag: "Failure",
          });
          expect(yield* Effect.promise(() => stat(snapshot).then((value) => value.isDirectory()))).toBe(true);
          yield* Effect.promise(() => rmdir(snapshot));
          const retried = yield* journal.captureCheckpoint(request.observed, []);
          expect(retried.checkpoint.ref).toMatch(/^[a-f0-9]{40}$/u);
        }),
      ).pipe(Effect.provide(layer)),
    );
  },
);

test("read-only inventory projects only owned journals, without visiting missing projects or snapshots", async () => {
  const { root, destination, path, layer, run } = await fixture();
  const inventory = () =>
    Effect.runPromise(readTemplateRunInventory().pipe(Effect.provide([layer, BunFileSystem.layer])));
  expect(await inventory()).toMatchObject({ entries: [], unreadableRoot: null, truncated: false });
  const missing = join(root, "missing");
  const terminal = join(root, "terminal");
  const mismatch = join(root, "mismatched");
  const newer = join(root, "newer");
  const corrupt = join(root, "corrupt");
  const runRoot = join(root, "data", "template-runs");
  const journalAt = (project: string) => join(runRoot, appIdentityKey("owner", project), "journal.json");

  await run((journal) => journal.start({ inputs, steps: [{ id: "private-step" }] }), missing);
  await run(
    (journal) =>
      Effect.gen(function* () {
        yield* journal.start({ inputs, steps: [] });
        yield* journal.next(resume);
      }),
    terminal,
  );
  await run((journal) => failedRun(journal), destination);
  const missingBytes = await readFile(journalAt(missing), "utf8");
  for (const [project, body] of [
    [mismatch, missingBytes],
    [newer, JSON.stringify({ version: 999, data: { private: "private-payload" } })],
    [corrupt, "{private-payload"],
  ] as const) {
    const file = journalAt(project);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, body);
  }
  // Snapshot contents and unknown names are outside the inventory.
  await mkdir(join(journalAt(missing), "..", "snapshot.git"));
  await writeFile(join(journalAt(missing), "..", "snapshot.git", "private"), "do not read");
  await mkdir(join(runRoot, "other"), { recursive: true });
  await writeFile(join(runRoot, "other", "journal.json"), "not a journal candidate");
  const watched = [path, ...[missing, terminal, mismatch, newer, corrupt].map(journalAt)];
  const before = await Promise.all(watched.map((file) => readFile(file, "utf8")));
  const beforeEntries = (await readdir(runRoot, { recursive: true })).sort();
  const got = await inventory();
  expect(got.entries).toHaveLength(6);
  expect(got.entries).toContainEqual({
    kind: "run",
    path: journalAt(missing),
    destination: AbsolutePath.make(missing),
    phase: "planned",
    completedSteps: 0,
    totalSteps: 1,
  });
  expect(got.entries).toContainEqual(expect.objectContaining({ destination: terminal, phase: "completed" }));
  expect(got.entries).toContainEqual(expect.objectContaining({ destination, phase: "failed-pending" }));
  expect(got.entries).toContainEqual({
    kind: "unreadable",
    path: journalAt(newer),
    reason: "This Lando version cannot read the journal version.",
  });
  for (const project of [mismatch, corrupt])
    expect(got.entries).toContainEqual(
      expect.objectContaining({ kind: "unreadable", path: journalAt(project) }),
    );
  for (const secret of ["private-payload", "private-step", inputs.answerDigest, "snapshot.git"])
    expect(JSON.stringify(got)).not.toContain(secret);
  expect(await Promise.all(watched.map((file) => readFile(file, "utf8")))).toEqual(before);
  expect((await readdir(runRoot, { recursive: true })).sort()).toEqual(beforeEntries);
  expect(await Bun.file(join(missing, ".lando.yml")).exists()).toBe(false);
});

test("limits journal candidates and does not mistake an unreadable namespace for an empty inventory", async () => {
  const { root, layer } = await fixture();
  const inventory = () =>
    Effect.runPromise(readTemplateRunInventory().pipe(Effect.provide([layer, BunFileSystem.layer])));
  const runRoot = join(root, "data", "template-runs");
  await mkdir(join(runRoot, ".."), { recursive: true });
  await writeFile(runRoot, "not a directory");
  expect(await inventory()).toMatchObject({ entries: [], unreadableRoot: runRoot, truncated: false });
  await rm(runRoot);
  await mkdir(runRoot);
  for (let index = 0; index <= 50; index += 1) {
    const dir = join(runRoot, index.toString(16).padStart(64, "0"));
    await mkdir(dir);
    await writeFile(join(dir, "journal.json"), "{");
  }
  const result = await inventory();
  expect(result).toMatchObject({ unreadableRoot: null, truncated: true, limit: 50 });
  expect(result.entries).toHaveLength(50);
  expect(result.entries.every((entry) => entry.kind === "unreadable")).toBe(true);
});

test.skipIf(process.platform === "win32")(
  "does not follow linked run directories or journal files",
  async () => {
    const { root, layer } = await fixture();
    const inventory = () =>
      Effect.runPromise(readTemplateRunInventory().pipe(Effect.provide([layer, BunFileSystem.layer])));
    const outside = join(root, "outside");
    const runRoot = join(root, "data", "template-runs");
    const journal = join(outside, "journal.json");
    await mkdir(outside);
    await writeFile(journal, "private outside bytes");
    await mkdir(join(runRoot, ".."), { recursive: true });
    await symlink(outside, runRoot, "dir");
    expect(await inventory()).toMatchObject({ entries: [], unreadableRoot: runRoot });
    await rm(runRoot);
    await mkdir(runRoot);
    const linked = join(runRoot, "a".repeat(64));
    const containing = join(runRoot, "b".repeat(64));
    await symlink(outside, linked, "dir");
    await mkdir(containing);
    await symlink(journal, join(containing, "journal.json"), "file");
    const got = await inventory();
    expect(got.entries).toMatchObject([
      { kind: "unreadable", reason: "The run directory is not a regular directory." },
      { kind: "unreadable", reason: "The journal is linked or is not a regular file." },
    ]);
    expect(await readFile(journal, "utf8")).toBe("private outside bytes");
  },
);
