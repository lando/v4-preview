import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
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
import { TemplateRunStateError } from "@lando/sdk/errors";
import { AbsolutePath, appIdentityKey } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Deferred, Effect, Fiber, Layer } from "effect";

import { withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import { EventPublicationObserver, layer as eventLayer } from "../../src/services/event-service.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { readTemplateRunInventory, withTemplateRunJournal } from "../../src/template-run/journal.ts";
import {
  type Checkpoint,
  type DriftEvidence,
  type RunInputs,
  type RunRequest,
  type TemplateRunJournal,
  planNext,
  planReceipt,
} from "../../src/template-run/journal-state.ts";

import { ManagedCheckpointWriter } from "../../src/template-run/managed-export.ts";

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
  const at = <A, E>(
    body: Parameters<typeof withTemplateRunJournal<A, E, PrivateFileAccessService>>[1],
    path = destination,
  ) => withTemplateRunJournal(path, body);
  const run = <A, E>(body: Parameters<typeof at<A, E>>[0], path = destination) =>
    Effect.runPromise(at(body, path).pipe(Effect.provide(layer)));
  const path = join(data, "template-runs", appIdentityKey("owner", destination), "journal.json");
  return { root, destination, path, layer, at, run };
};

const treeFingerprint = async (root: string) => {
  const entries: Array<{
    path: string;
    mode: number;
    ino: number;
    mtimeMs: number;
    value: string | null;
  }> = [];
  const walk = async (path: string) => {
    const absolute = join(root, path);
    const info = await lstat(absolute);
    const value = info.isSymbolicLink()
      ? await readlink(absolute)
      : info.isFile()
        ? sha256Hex(await readFile(absolute))
        : null;
    entries.push({ path, mode: info.mode, ino: info.ino, mtimeMs: info.mtimeMs, value });
    if (info.isDirectory()) {
      for (const child of (await readdir(absolute)).sort()) await walk(join(path, child));
    }
  };
  await walk("");
  return entries;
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

const claimCapturedStep = Effect.fnUntraced(function* (journal: Handle, id: string, keepFailed = false) {
  const request = action(yield* journal.next(resume), "checkpoint");
  expect(request.step.id).toBe(id);
  const captured = yield* journal.captureCheckpoint(request.observed, []);
  return action(
    yield* journal.next({
      ...resume,
      keepFailed,
      checkpoint: captured.ticket,
    }),
    "execute-step",
  );
});

const evidence = (
  preview: Extract<Next, { kind: "recovery-blocked" }>,
  drift: DriftEvidence["drift"] = "unchanged",
): DriftEvidence => ({ observed: preview.observed, action: preview.recovery.kind, drift });

const plannedRestoration = (
  run: TemplateRunJournal | null,
  request: RunRequest,
  preview: Extract<Next, { kind: "recovery-blocked" }>,
) => {
  const decision = planNext(run, request, evidence(preview));
  if (decision instanceof TemplateRunStateError) throw decision;
  if (!decision.change?.next) throw new Error("Expected a planned restoration transition.");
  return decision.change.next;
};

const failedRun = Effect.fnUntraced(function* (journal: Handle) {
  yield* journal.start({ inputs, steps: [{ id: "only" }] });
  const step = yield* claimCapturedStep(journal, "only");
  return yield* journal.settle(step.token, { kind: "step-failed", exitCode: 17 });
});

const failedCapturedRun = Effect.fnUntraced(function* (journal: Handle) {
  yield* journal.start({ inputs, steps: [{ id: "only" }] });
  const step = yield* claimCapturedStep(journal, "only");
  yield* journal.settle(step.token, { kind: "step-failed" });
});

test("a held publication cannot issue a restore action or settle a receipt", () => {
  const destination = AbsolutePath.make(join(tmpdir(), "synthetic"));
  const checkpoint = { ref: "empty", modes: {}, emptyDirectories: [] };
  const identity = { device: "1", inode: "2", birth: "3" };
  const record: TemplateRunJournal = {
    destination,
    runId: crypto.randomUUID(),
    revision: 4,
    inputs,
    steps: [{ id: "files" }],
    state: { phase: "running", checkpoint, keepFailed: false },
    initial: checkpoint,
    ownedResources: [],
    completed: [],
    notRestored: [],
    publication: {
      parent: identity,
      root: { ...identity, inode: "4" },
      staging: { ...identity, inode: "5" },
      snapshot: { root: { ...identity, inode: "6" }, entries: [] },
      files: [{ path: "README", identity: { ...identity, inode: "7" } }],
    },
  };
  for (const decision of [
    planNext(record, { kind: "resume", inputs }),
    planNext(
      record,
      { kind: "abort" },
      {
        observed: { runId: record.runId, revision: record.revision },
        action: "restore-run",
        drift: "unchanged",
      },
    ),
    planReceipt(record, { kind: "step-completed", createdPaths: ["README"] }),
  ]) {
    expect(decision).toBeInstanceOf(TemplateRunStateError);
    expect(decision).toMatchObject({
      message: "This template publication is held for safety. No files were restored.",
    });
  }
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
      yield* journal.start({ inputs, steps: [{ id: "only" }] });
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
          checkpoint: Symbol("unissued checkpoint"),
        }),
      );
      expect(stale).toMatchObject({ _tag: "Failure", failure: { _tag: "TemplateRunStateError" } });
      const next = yield* claimCapturedStep(journal, "only");
      expect(yield* journal.read).toMatchObject({
        state: { phase: "running", checkpoint: next.checkpoint },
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
      const checkpoints = new Map<string, Checkpoint>();
      for (const id of ["prefix", "group-one", "intervening"]) {
        const step = yield* claimCapturedStep(journal, id);
        checkpoints.set(id, step.checkpoint);
        yield* journal.settle(step.token, {
          kind: "step-completed",
          createdPaths: [`${id}.txt`],
          ...(id === "group-one" ? { ownedResources: [createdVolume] } : {}),
        });
      }
      const initial = checkpoints.get("prefix");
      const group = checkpoints.get("group-one");
      if (initial === undefined || group === undefined) throw new Error("Expected both checkpoints.");
      const step = yield* claimCapturedStep(journal, "group-two");
      expect(yield* journal.settle(step.token, { kind: "step-failed", exitCode: 17 })).toMatchObject({
        state: { phase: "failed-pending", failure: { reason: "step", exitCode: 17 } },
      });
      const preview = action(yield* journal.next(resume), "recovery-blocked");
      expect(preview.recovery).toEqual({
        kind: "restore-step",
        rewindTo: 1,
        checkpoint: group,
      });
      const restoring = plannedRestoration(yield* journal.read, resume, preview);
      const receipt = planReceipt(restoring, {
        kind: "restored",
        notRestored: ["ignored", "nested", "ignored"],
      });
      if (receipt instanceof TemplateRunStateError) throw receipt;
      const restored = receipt.next;
      expect(restored).toMatchObject({
        completed: [{ checkpoint: initial, createdPaths: ["prefix.txt"] }],
        initial,
        ownedResources: [createdVolume],
        notRestored: ["ignored", "nested"],
        state: { phase: "failed-restored", failure: { stepIndex: 3, reason: "step", exitCode: 17 } },
      });
      expect(planNext(restored, resume)).toMatchObject({
        action: { kind: "checkpoint", step: { id: "group-one" } },
      });
      const rollback = action(yield* journal.next(abort), "recovery-blocked");
      expect(rollback.recovery).toEqual({
        kind: "restore-run",
        checkpoint: initial,
        ownedResources: [createdVolume],
      });
      const aborting = plannedRestoration(yield* journal.read, abort, rollback);
      expect(planReceipt(aborting, { kind: "restored", notRestored: ["other"] })).toMatchObject({
        next: { state: { phase: "aborted", receipt: { notRestored: ["other"] } } },
      });
    }),
  );
});

test("a kept failure stays blocked even when checkpoint bytes match", async () => {
  const { destination, path, run } = await fixture();
  await mkdir(destination);
  await writeFile(join(destination, "original.txt"), "original");
  await run((journal) =>
    Effect.gen(function* () {
      yield* journal.start({ inputs, steps: [{ id: "only" }] });
      const step = yield* claimCapturedStep(journal, "only", true);
      yield* journal.settle(step.token, { kind: "step-failed", exitCode: 17 });
    }),
  );
  const bytes = await readFile(path);
  const project = await treeFingerprint(destination);

  await run((journal) =>
    Effect.gen(function* () {
      const current = yield* journal.read;
      expect(current).toMatchObject({
        state: { phase: "failed-kept", failure: { reason: "step", exitCode: 17 } },
      });
      const preview = action(yield* journal.next(resume), "recovery-blocked");
      const { assessment } = yield* journal.inspectRecoveryCheckpoint(preview.observed);
      expect(assessment).toEqual({
        recovery: "unverified",
        reason: "no-run-bound-path-receipts",
        paths: [{ path: "original.txt", status: "already-correct" }],
      });

      // The pure planner still validates evidence supplied by its trusted caller.
      const observed = evidence(preview, "changed");
      expect(planNext(current, resume, observed)).toMatchObject({
        action: { kind: "recovery-blocked", drift: "changed" },
      });
      expect(
        planNext(current, resume, {
          ...observed,
          observed: { ...observed.observed, revision: observed.observed.revision - 1 },
        }),
      ).toMatchObject({ action: { kind: "recovery-blocked", drift: "unverified" } });

      const asserted = { ...resume, evidence: evidence(preview) };
      expect(yield* journal.next(asserted)).toMatchObject({ kind: "recovery-blocked", drift: "unverified" });
      expect(yield* journal.read).toEqual(current);
    }),
  );
  expect(await readFile(path)).toEqual(bytes);
  expect(await treeFingerprint(destination)).toEqual(project);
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
            yield* claimCapturedStep(journal, "only");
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
      const running = yield* journal.read;
      expect(running).toMatchObject({ state: { phase: "running" } });
      expect(preview.recovery.checkpoint).toEqual(running?.initial);
      expect(plannedRestoration(running, resume, preview)).toMatchObject({
        state: { phase: "restoring-step", failure: { reason: "interrupted" } },
      });
      expect(yield* journal.read).toEqual(running);
    }),
  );
});

test("concurrent top-level journal sessions serialize on the app lock", async () => {
  const { at, layer, run } = await fixture();
  await run((journal) => journal.start({ inputs, steps: [{ id: "only" }] }));
  const contended = Deferred.makeUnsafe<void>();
  await Effect.runPromise(
    Effect.gen(function* () {
      const firstClaimed = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      const first = yield* Effect.forkChild(
        at((journal) =>
          Effect.gen(function* () {
            const next = action(yield* journal.next(abort), "restore-run");
            yield* Deferred.succeed(firstClaimed, undefined);
            yield* Deferred.await(releaseFirst);
            yield* journal.settle(next.token, { kind: "restored", notRestored: [] });
          }),
        ),
      );
      yield* Deferred.await(firstClaimed);
      const second = yield* Effect.forkChild(at((journal) => journal.next(abort)));
      yield* Deferred.await(contended);
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(first);
      expect(yield* Fiber.join(second)).toMatchObject({ kind: "cleanup", outcome: "aborted" });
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
  const restoring = await run((journal) =>
    Effect.gen(function* () {
      yield* journal.start({
        inputs,
        steps: [
          { id: "first", group: "group" },
          { id: "last", group: "group" },
        ],
      });
      const first = yield* claimCapturedStep(journal, "first");
      yield* journal.settle(first.token, { kind: "step-completed", createdPaths: [] });
      const last = yield* claimCapturedStep(journal, "last");
      yield* journal.settle(last.token, { kind: "step-failed" });
      const preview = action(yield* journal.next(resume), "recovery-blocked");
      return plannedRestoration(yield* journal.read, resume, preview);
    }),
  );

  const saved = JSON.parse(await readFile(path, "utf8")) as { version: number };
  const frame = { version: saved.version, data: restoring };
  const validBytes = JSON.stringify(frame);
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
      expect(preview.recovery).toMatchObject({ rewindTo: 0, checkpoint: restoring.initial });
      expect(yield* journal.read).toEqual(restoring);
    }),
  );
});

test("invalid transitions and stale no-work abort receipts leave the journal intact", async () => {
  const { path, run } = await fixture();
  const readBytes = Effect.promise(() => readFile(path, "utf8"));
  const previous = await run((journal) =>
    Effect.gen(function* () {
      yield* journal.start({ inputs, steps: [{ id: "only" }] });
      const planned = yield* readBytes;
      action(yield* journal.next(resume), "checkpoint");
      const invalid = yield* journal
        .next({
          ...resume,
          checkpoint: Symbol("unissued checkpoint"),
        })
        .pipe(Effect.result);
      expect(invalid).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "TemplateRunStateError" },
      });
      expect(yield* readBytes).toBe(planned);
      const noWork = action(yield* journal.next(abort), "restore-run");
      expect(noWork.checkpoint).toBeUndefined();
      expect(noWork.ownedResources).toEqual([]);
      const aborting = yield* readBytes;
      const impossible = yield* journal
        .settle(noWork.token, { kind: "restored", notRestored: ["never-written"] })
        .pipe(Effect.result);
      expect(impossible).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "decode" },
      });
      expect(yield* readBytes).toBe(aborting);
      return { token: noWork.token, aborting };
    }),
  );
  await run((journal) =>
    Effect.gen(function* () {
      const current = action(yield* journal.next(abort), "restore-run");
      // Reopening preserves the intent and revision while issuing a new session token.
      expect(current.token).toEqual(previous.token);
      const receipt = { kind: "restored", notRestored: [] } as const;
      expect(yield* Effect.result(journal.settle(previous.token, receipt))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "TemplateRunStateError" },
      });
      expect(yield* readBytes).toBe(previous.aborting);
      yield* journal.settle(current.token, receipt);
      const cleanup = action(yield* journal.next(abort), "cleanup");
      expect(cleanup.outcome).toBe("aborted");
      yield* journal.settle(cleanup.token, { kind: "cleaned" });
      expect(yield* journal.next(abort)).toEqual({ kind: "no-run" });
    }),
  );
});

test("rejects a fabricated checkpoint using the current preview", async () => {
  const { run } = await fixture();
  await run((journal) =>
    Effect.gen(function* () {
      yield* journal.start({ inputs, steps: [{ id: "only" }] });
      const request = action(yield* journal.next(resume), "checkpoint");
      const forged = { observed: request.observed, step: request.step.id, value: checkpoint("forged") };
      const result = yield* Effect.result(
        journal.next({ ...resume, checkpoint: forged as unknown as symbol }),
      );
      expect(result._tag).toBe("Failure");
      expect((yield* journal.read)?.revision).toBe(request.observed.revision);
    }),
  );
});

test("refuses a redirected destination and invalidates the earlier capture", async () => {
  const { root, destination, run } = await fixture();
  const outside = join(root, "independent");
  await mkdir(destination);
  await mkdir(outside);
  await writeFile(join(outside, "untouched.txt"), "independent data");
  await run((journal) =>
    Effect.gen(function* () {
      yield* journal.start({ inputs, steps: [{ id: "files" }] });
      const preview = action(yield* journal.next(resume), "checkpoint");
      const earlier = yield* journal.captureCheckpoint(preview.observed, []);
      yield* Effect.promise(async () => {
        await rename(destination, join(root, "original"));
        await symlink(outside, destination, process.platform === "win32" ? "junction" : "dir");
      });
      expect((yield* Effect.result(journal.captureCheckpoint(preview.observed, [])))._tag).toBe("Failure");
      expect((yield* Effect.result(journal.next({ ...resume, checkpoint: earlier.ticket })))._tag).toBe(
        "Failure",
      );
      expect((yield* journal.read)?.revision).toBe(preview.observed.revision);
    }),
  );
  expect(await readFile(join(outside, "untouched.txt"), "utf8")).toBe("independent data");
});

test.skipIf(process.platform === "win32")(
  "managed export refuses overlapping claims and unconfirmed receipts",
  async () => {
    const { root, destination, path, run } = await fixture();
    await mkdir(destination);
    const readme = join(destination, "README.md");
    await writeFile(readme, "synthetic approved text");
    await chmod(readme, 0o644);
    await run((journal) => journal.captureApprovedCheckpoint(["README.md"]));
    const retained = await readFile(path);
    const folder = "review-copy";
    const location = AbsolutePath.make(join(root, folder));
    const overlapping = AbsolutePath.make(join(destination, folder));

    // These injected capabilities only exercise contract errors. They never write.
    for (const claimedLocation of [overlapping, location]) {
      let sent = 0;
      const exportEffect = run((journal) =>
        journal.exportInitialCheckpoint(folder).pipe(
          Effect.provideService(ManagedCheckpointWriter, {
            admit: (request) =>
              Effect.succeed({
                location: claimedLocation,
                publish: (entries) =>
                  Effect.sync(() => {
                    sent += 1;
                    expect(entries.map(({ kind, path, mode }) => ({ kind, path, mode }))).toEqual([
                      { kind: "file", path: "README.md", mode: 0o644 },
                    ]);
                    return {
                      kind: "published" as const,
                      location,
                      runId: request.runId,
                      revision: request.revision + 1,
                      tree: request.tree,
                    };
                  }),
              }),
          }),
        ),
      );
      const wasOverlapping = claimedLocation === overlapping;
      await expect(exportEffect).rejects.toMatchObject({
        _tag: "TemplateRunStateError",
        message: wasOverlapping
          ? "The managed writer did not admit a distinct export location."
          : "The managed export outcome could not be confirmed.",
      });
      expect(sent).toBe(wasOverlapping ? 0 : 1);
    }
    expect(await readFile(path)).toEqual(retained);
    expect(await readFile(readme, "utf8")).toBe("synthetic approved text");
    await expect(lstat(location)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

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
        const captured = yield* journal.captureCheckpoint(request.observed, []);
        const repeated = yield* journal.captureCheckpoint(request.observed, ["managed.generated"]);
        expect(repeated.excluded).toEqual(["user.generated"]);
        expect((yield* Effect.result(journal.next({ ...resume, checkpoint: captured.ticket })))._tag).toBe(
          "Failure",
        );

        expect((yield* journal.read)?.revision).toBe(request.observed.revision);
        const claimed = action(
          yield* journal.next({ ...resume, checkpoint: repeated.ticket }),
          "execute-step",
        );
        expect(claimed.checkpoint.ref).toMatch(/^[a-f0-9]{40}$/u);
        expect(claimed.checkpoint.modes["managed.generated"]).toBeDefined();
        expect(claimed.checkpoint.modes["user.generated"]).toBeUndefined();
        expect((yield* journal.read)?.initial?.exportScope).toEqual({
          allowed: 0,
          excluded: 1,
          protected: 2,
        });
        expect((yield* journal.read)?.state).toMatchObject({ checkpoint: claimed.checkpoint });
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
          const step = action(yield* journal.next({ ...resume, checkpoint: retried.ticket }), "execute-step");
          expect(step.checkpoint.ref).toMatch(/^[a-f0-9]{40}$/u);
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

test("inspects verified grouped and whole-run checkpoint manifests without authorizing recovery", async () => {
  const { destination, path, run } = await fixture();
  await mkdir(destination);
  const file = join(destination, "tool.txt");
  await writeFile(file, "before");
  await writeFile(join(destination, ".gitignore"), "*.local\n");
  await mkdir(join(destination, ".git"));
  await writeFile(join(destination, ".git", "index"), "untouched project metadata");
  await mkdir(join(destination, "settings"));
  await writeFile(join(destination, "settings", "user.local"), "protected ignored bytes");
  await mkdir(join(destination, "nested"));
  await writeFile(join(destination, "nested", ".git"), "gitdir: elsewhere\n");
  await writeFile(join(destination, "nested", "data"), "protected nested bytes");
  await run((journal) =>
    Effect.gen(function* () {
      yield* journal.start({
        inputs,
        steps: [
          { id: "prefix" },
          { id: "first", group: "together" },
          { id: "between" },
          { id: "last", group: "together" },
        ],
      });
      for (const id of ["prefix", "first", "between", "last"]) {
        const claimed = yield* claimCapturedStep(journal, id);
        yield* Effect.promise(() => writeFile(join(destination, `${id}.txt`), "fixture"));
        if (id === "last") yield* journal.settle(claimed.token, { kind: "step-failed" });
        else yield* journal.settle(claimed.token, { kind: "step-completed", createdPaths: [`${id}.txt`] });
      }
    }),
  );
  const before = await treeFingerprint(path);
  const snapshot = join(path, "..", "snapshot.git");
  const retained = await treeFingerprint(snapshot);
  const projectFiles = await treeFingerprint(destination);

  await run((journal) =>
    Effect.gen(function* () {
      const preview = action(yield* journal.next(resume), "recovery-blocked");
      const forged = yield* Effect.result(journal.inspectRecoveryCheckpoint({ ...preview.observed }));
      expect(forged._tag).toBe("Failure");
      const grouped = action(yield* journal.next(resume), "recovery-blocked");
      expect((yield* Effect.result(journal.inspectRecoveryCheckpoint(preview.observed)))._tag).toBe(
        "Failure",
      );
      if (grouped.recovery.checkpoint === undefined) throw new Error("Expected the grouped checkpoint.");
      const groupedRef = grouped.recovery.checkpoint.ref;
      // Exposed preview metadata is not the source of authority for inspection.
      Object.assign(grouped.recovery.checkpoint, { ref: "untrusted-preview" });
      const manifest = yield* journal.inspectRecoveryCheckpoint(grouped.observed);
      expect(manifest).toMatchObject({ kind: "verified-checkpoint-manifest", ref: groupedRef });
      expect(manifest.entries.map(({ path }) => path)).toEqual([
        ".gitignore",
        "prefix.txt",
        "settings",
        "tool.txt",
      ]);
      expect(JSON.stringify(manifest)).not.toContain("fixture");
      expect(manifest.assessment).toMatchObject({
        recovery: "unverified",
        reason: "no-run-bound-path-receipts",
      });
      expect(manifest.assessment.paths).toContainEqual({
        path: "first.txt",
        status: "unverified",
        reason: "not-captured",
      });
      expect(manifest.assessment.paths).toContainEqual({
        path: "nested",
        status: "unverified",
        reason: "not-captured",
      });
      expect(yield* journal.inspectRecoveryCheckpoint(grouped.observed)).toEqual(manifest);
      const whole = action(yield* journal.next(abort), "recovery-blocked");
      expect((yield* Effect.result(journal.inspectRecoveryCheckpoint(grouped.observed)))._tag).toBe(
        "Failure",
      );
      if (whole.recovery.checkpoint === undefined) throw new Error("Expected the whole-run checkpoint.");
      const initial = yield* journal.inspectRecoveryCheckpoint(whole.observed);
      expect(initial).toMatchObject({
        kind: "verified-checkpoint-manifest",
        ref: whole.recovery.checkpoint.ref,
      });
      expect(initial.assessment).toMatchObject({
        recovery: "unverified",
        reason: "no-run-bound-path-receipts",
      });
      expect(initial.ref).not.toBe(manifest.ref);
      expect(initial.entries.map(({ path }) => path)).toEqual([".gitignore", "settings", "tool.txt"]);
      expect(yield* journal.next({ ...resume, inputs: { ...inputs, mode: "add" } })).toMatchObject({
        kind: "inputs-changed",
      });
      expect((yield* Effect.result(journal.inspectRecoveryCheckpoint(whole.observed)))._tag).toBe("Failure");
      expect((yield* journal.next(resume)).kind).toBe("recovery-blocked");
    }),
  );
  expect(await treeFingerprint(path)).toEqual(before);
  expect(await treeFingerprint(snapshot)).toEqual(retained);
  expect(await treeFingerprint(destination)).toEqual(projectFiles);
});

test.skipIf(process.platform === "win32")(
  "assesses mixed recovery paths without attributing drift or changing bytes",
  async () => {
    const { root, destination, path, run } = await fixture();
    await mkdir(destination);
    const file = (name: string) => join(destination, name);
    await mkdir(file(".git"));
    await writeFile(file(".git/index"), "original git metadata");
    await writeFile(file(".gitignore"), "*.local\n");
    await mkdir(file("empty"));
    await mkdir(file("redirected"));
    await writeFile(file("redirected/child"), "original child");
    await mkdir(file("nested-after"));
    await writeFile(file("nested-after/child"), "original child");
    for (const name of ["correct", "changed", "missing", "mode", "linked", "hardlinked", "longer"])
      await writeFile(file(name), "original", { mode: 0o644 });
    await chmod(file("mode"), 0o644);
    await writeFile(file("ignored.local"), "ignored original");
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "child"), "outside sentinel");
    // The normal legacy journal contains no post-failure path ownership evidence.
    await run(failedCapturedRun);
    await writeFile(file("changed"), "modified");
    await writeFile(file("longer"), "unattributed change");
    await rm(file("missing"));
    await chmod(file("mode"), 0o600);
    await rm(file("linked"));
    await symlink(join(outside, "child"), file("linked"));
    await rm(file("hardlinked"));
    await link(join(outside, "child"), file("hardlinked"));
    await writeFile(file("nested-after/.git"), "gitdir: elsewhere\n");
    await rm(file("redirected"), { recursive: true });
    await symlink(outside, file("redirected"), "dir");
    await writeFile(file("empty/new"), "not in checkpoint");
    await writeFile(file("ignored.local"), "ignored change");
    await writeFile(file("new"), "unknown creator");

    const snapshot = join(path, "..", "snapshot.git");
    const original = await treeFingerprint(destination);
    const retained = await treeFingerprint(snapshot);
    const journalBytes = await readFile(path);
    const sentinel = await treeFingerprint(outside);
    await run((journal) =>
      Effect.gen(function* () {
        const before = yield* journal.read;
        for (const request of [resume, abort]) {
          const preview = action(yield* journal.next(request), "recovery-blocked");
          const { assessment } = yield* journal.inspectRecoveryCheckpoint(preview.observed);
          expect(assessment).toEqual({
            recovery: "unverified",
            reason: "no-run-bound-path-receipts",
            paths: [
              { path: ".gitignore", status: "already-correct" },
              { path: "changed", status: "conflicting", reason: "checkpoint-difference" },
              { path: "correct", status: "already-correct" },
              { path: "empty", status: "already-correct" },
              { path: "empty/new", status: "unverified", reason: "not-captured" },
              { path: "hardlinked", status: "unverified", reason: "unsafe-or-unreadable" },
              { path: "linked", status: "unverified", reason: "unsafe-or-unreadable" },
              { path: "longer", status: "conflicting", reason: "checkpoint-difference" },
              { path: "missing", status: "conflicting", reason: "checkpoint-difference" },
              { path: "mode", status: "conflicting", reason: "checkpoint-difference" },
              { path: "nested-after", status: "unverified", reason: "unsafe-or-unreadable" },
              { path: "nested-after/child", status: "unverified", reason: "unsafe-or-unreadable" },
              { path: "redirected", status: "unverified", reason: "unsafe-or-unreadable" },
              { path: "redirected/child", status: "unverified", reason: "unsafe-or-unreadable" },
              { path: "ignored.local", status: "unverified", reason: "not-captured" },
              { path: "new", status: "unverified", reason: "not-captured" },
            ],
          });
          let current = preview;
          for (const drift of ["unchanged", "changed", "unverified"] as const) {
            // A stale caller can still supply extra properties at runtime.
            const asserted = { ...request, evidence: evidence(current, drift) };
            const blocked = action(yield* journal.next(asserted), "recovery-blocked");
            expect(blocked).toMatchObject({ drift: "unverified", observed: current.observed });
            current = blocked;
            expect(yield* journal.read).toEqual(before);
          }
        }
      }),
    );
    expect(await treeFingerprint(destination)).toEqual(original);
    expect(await treeFingerprint(snapshot)).toEqual(retained);
    expect(await readFile(path)).toEqual(journalBytes);
    expect(await treeFingerprint(outside)).toEqual(sentinel);
  },
);

test("inspection rejects a stale journal revision and invalid retained metadata without modifying either tree", async () => {
  const { destination, path, run } = await fixture();
  await mkdir(destination);
  await writeFile(join(destination, "tool.txt"), "original");
  const snapshot = join(path, "..", "snapshot.git");
  await run(failedCapturedRun);
  // A retained manifest neither describes nor undoes the user's later edit.
  await writeFile(join(destination, "tool.txt"), "user edit");
  const project = await treeFingerprint(destination);
  const retained = await treeFingerprint(snapshot);
  const original = JSON.parse(await readFile(path, "utf8")) as {
    version: number;
    data: TemplateRunJournal;
  };
  const state = original.data.state;
  if (state.phase !== "failed-pending") throw Error("Expected a failed step.");

  await run((journal) =>
    Effect.gen(function* () {
      const first = action(yield* journal.next(resume), "recovery-blocked");
      const valid = yield* journal.inspectRecoveryCheckpoint(first.observed);
      expect(valid.kind).toBe("verified-checkpoint-manifest");
      const changed = { ...original, data: { ...original.data, revision: original.data.revision + 1 } };
      // Simulate a journal revision from outside this handle.
      const revised = JSON.stringify(changed);
      yield* Effect.promise(() => writeFile(path, revised));
      expect(yield* Effect.result(journal.inspectRecoveryCheckpoint(first.observed))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "TemplateRunStateError", message: "This recovery request is stale." },
      });
      expect(yield* Effect.promise(() => readFile(path, "utf8"))).toBe(revised);
      const pending = action(yield* journal.next(resume), "recovery-blocked");
      const otherOwner = JSON.stringify({
        ...changed,
        data: { ...changed.data, destination: join(destination, "other") },
      });
      yield* Effect.promise(() => writeFile(path, otherOwner));
      const wrongOwner = yield* Effect.promise(() => treeFingerprint(path));
      expect(yield* Effect.result(journal.inspectRecoveryCheckpoint(pending.observed))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "TemplateRunStateError", message: "This recovery request is stale." },
      });
      expect(yield* Effect.promise(() => treeFingerprint(path))).toEqual(wrongOwner);

      const modes = { ...state.checkpoint.modes, "extra.txt": 0o644 };
      const invalid = {
        ...state.checkpoint,
        modes,
        ...(state.checkpoint.exportScope === undefined
          ? {}
          : { exportScope: { ...state.checkpoint.exportScope, protected: Object.keys(modes).length } }),
      };
      for (const request of [resume, abort]) {
        const bad = JSON.stringify({
          ...changed,
          data: { ...changed.data, initial: invalid, state: { ...state, checkpoint: invalid } },
        });
        yield* Effect.promise(() => writeFile(path, bad));
        const blocked = action(yield* journal.next(request), "recovery-blocked");
        const before = yield* Effect.promise(() => treeFingerprint(path));
        expect(yield* Effect.result(journal.inspectRecoveryCheckpoint(blocked.observed))).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "TemplateRunStateError",
            message: "The retained template checkpoint could not be read safely.",
          },
        });
        expect(yield* Effect.promise(() => treeFingerprint(path))).toEqual(before);
        expect(yield* journal.next(request)).toMatchObject({ kind: "recovery-blocked", drift: "unverified" });
      }
    }),
  );

  expect(await treeFingerprint(destination)).toEqual(project);
  expect(await treeFingerprint(snapshot)).toEqual(retained);
});

test("a missing retained snapshot refuses inspection and is not initialized by recovery", async () => {
  const { path, layer, run } = await fixture();
  await run((journal) => failedRun(journal));
  const before = await readFile(path);
  const snapshot = join(path, "..", "snapshot.git");
  await rm(snapshot, { recursive: true });
  const preview = action(await run((journal) => journal.next(resume)), "recovery-blocked");
  const { journal, observed } = await run((journal) =>
    Effect.gen(function* () {
      expect((yield* Effect.result(journal.inspectRecoveryCheckpoint(preview.observed)))._tag).toBe(
        "Failure",
      );
      const current = action(yield* journal.next(resume), "recovery-blocked");
      expect(yield* Effect.result(journal.inspectRecoveryCheckpoint(current.observed))).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "TemplateRunStateError",
          message: "The retained template checkpoint could not be read safely.",
        },
      });
      return { journal, observed: current.observed };
    }),
  );
  expect(
    await Effect.runPromise(
      journal.inspectRecoveryCheckpoint(observed).pipe(Effect.result, Effect.provide(layer)),
    ),
  ).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "TemplateRunStateError", message: "A current recovery request is required." },
  });
  await expect(stat(snapshot)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(path)).toEqual(before);
});

test.skipIf(process.platform === "win32")(
  "inspection refuses to adopt a non-owner-only retained snapshot",
  async () => {
    const { destination, path, run } = await fixture();
    await mkdir(destination);
    const snapshot = join(path, "..", "snapshot.git");
    await run((journal) =>
      Effect.gen(function* () {
        yield* failedCapturedRun(journal);
        const request = action(yield* journal.next(resume), "recovery-blocked");
        expect((yield* journal.inspectRecoveryCheckpoint(request.observed)).entries).toEqual([]);
        yield* Effect.promise(() => chmod(snapshot, 0o755));
        expect((yield* Effect.result(journal.inspectRecoveryCheckpoint(request.observed)))._tag).toBe(
          "Failure",
        );
        expect((yield* Effect.promise(() => stat(snapshot))).mode & 0o777).toBe(0o755);
        yield* Effect.promise(() => chmod(snapshot, 0o700));
        expect((yield* journal.inspectRecoveryCheckpoint(request.observed)).entries).toEqual([]);
      }),
    );
  },
);

test.each([false, true])("holds the first protected journal record (precreated=%s)", async (precreated) => {
  const { destination, path, run } = await fixture();
  if (precreated) await mkdir(destination);
  await run((journal) => journal.startProtected({ inputs, steps: [{ id: "files" }] }));
  const first = await readFile(path, "utf8");
  expect(JSON.parse(first).data).toMatchObject({
    revision: 0,
    protectedStart: "files-v1",
    state: { phase: "planned" },
  });
  await run((journal) =>
    Effect.gen(function* () {
      for (const request of [resume, abort]) {
        expect(yield* Effect.result(journal.next(request))).toMatchObject({
          _tag: "Failure",
          failure: { remediation: "Preserve the destination and journal for inspection." },
        });
      }
    }),
  );
  expect(await readFile(path, "utf8")).toBe(first);
  if (precreated) expect(await readdir(destination)).toEqual([]);
  else await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
});

test("binds protected create intent to the live one-file claim and holds interrupted runs", async () => {
  const { destination, run } = await fixture();
  await mkdir(destination);
  const rootIdentity = await lstat(destination, { bigint: true });
  await run((journal) =>
    Effect.gen(function* () {
      yield* journal.startProtected({ inputs, steps: [{ id: "files" }] });
      const request = action(yield* journal.next(resume), "checkpoint");
      const captured = yield* journal.captureCheckpoint(request.observed, []);
      expect(yield* journal.read).toMatchObject({ protectedStart: "files-v1", state: { phase: "planned" } });
      const { token } = action(
        yield* journal.next({ ...resume, checkpoint: captured.ticket }),
        "execute-step",
      );
      expect(yield* journal.read).toMatchObject({ protectedStart: "files-v1", state: { phase: "running" } });
      const intent = {
        version: 1,
        leaf: "fixture.private",
        rootDevice: String(rootIdentity.dev),
        rootInode: String(rootIdentity.ino),
        device: "10",
        inode: "20",
      } as const;
      expect(yield* Effect.result(journal.recordProtectedCreateIntent({ ...token }, intent))).toMatchObject({
        _tag: "Failure",
      });
      const updated = yield* journal.recordProtectedCreateIntent(token, intent);
      expect(updated.revision).toBe(token.revision + 1);
      expect(yield* journal.read).toMatchObject({
        protectedStart: "files-v1",
        revision: updated.revision,
        state: { phase: "running", protectedCreate: intent },
      });
      expect(yield* Effect.result(journal.recordProtectedCreateIntent(updated, intent))).toMatchObject({
        _tag: "Failure",
      });
      const receipt = { kind: "step-completed", createdPaths: [intent.leaf] } as const;
      expect(yield* Effect.result(journal.settle(token, receipt))).toMatchObject({ _tag: "Failure" });
      expect(yield* Effect.result(journal.settle(updated, receipt))).toMatchObject({ _tag: "Failure" });
    }),
  );
  const leaf = join(destination, "fixture.private");
  await expect(lstat(leaf)).rejects.toMatchObject({ code: "ENOENT" });
  for (const visible of [false, true]) {
    if (visible) await writeFile(leaf, "inert occupant", { mode: 0o600 });
    const occupant = visible ? await lstat(leaf) : undefined;
    await run((journal) =>
      Effect.gen(function* () {
        expect(yield* Effect.result(journal.next(resume))).toMatchObject({ _tag: "Failure" });
        expect(yield* Effect.result(journal.next(abort))).toMatchObject({ _tag: "Failure" });
        expect(yield* journal.read).toMatchObject({ state: { phase: "running" } });
        expect(yield* journal.inspectProtectedCreate()).toBe(
          process.platform !== "linux" ? "unavailable" : visible ? "ambiguous-visible" : "not-visible",
        );
      }),
    );
    if (occupant !== undefined) {
      expect(await lstat(leaf)).toMatchObject({ ino: occupant.ino, mode: occupant.mode });
      expect(await readFile(leaf, "utf8")).toBe("inert occupant");
    }
  }
});

test.skipIf(process.platform !== "linux" || process.arch !== "x64")(
  "settles a protected create only after the live native publisher syncs",
  async () => {
    const { root, destination, run } = await fixture();
    await mkdir(destination);
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", ...args], {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      });
    expect(git("init", "--quiet", "--template=").exitCode).toBe(0);
    await writeFile(join(root, ".gitignore"), "/project/fixture.private\n");
    const stat = await lstat(destination, { bigint: true });
    const expectedRoot = { device: stat.dev, inode: stat.ino };
    const bytes = new TextEncoder().encode("inert private fixture");
    const path = join(destination, "fixture.private");
    await run((journal) =>
      Effect.gen(function* () {
        yield* journal.startProtected({ inputs, steps: [{ id: "files" }] });
        const { token } = yield* claimCapturedStep(journal, "files");
        let checked = 0;
        yield* journal.publishProtectedCreate(
          token,
          "fixture.private",
          bytes,
          expectedRoot,
          Effect.sync(() => {
            expect(git("ls-files", "--", "project/fixture.private").stdout.toString()).toBe("");
            expect(git("check-ignore", "--", "project/fixture.private").exitCode).toBe(0);
            checked++;
          }),
        );
        expect(checked).toBe(2);
        expect(yield* journal.read).toMatchObject({
          protectedStart: "files-v1",
          state: { phase: "completed" },
          completed: [],
          protectedCompletion: { leaf: "fixture.private" },
        });
        expect(
          yield* Effect.result(
            journal.publishProtectedCreate(token, "fixture.private", bytes, expectedRoot, Effect.void),
          ),
        ).toMatchObject({ _tag: "Failure" });
      }),
    );
    await run((journal) =>
      Effect.gen(function* () {
        expect(yield* Effect.result(journal.next(abort))).toMatchObject({ _tag: "Failure" });
        expect(yield* Effect.result(journal.next(resume))).toMatchObject({ _tag: "Failure" });
        expect(yield* journal.read).toMatchObject({
          protectedStart: "files-v1",
          state: { phase: "completed" },
          completed: [],
          protectedCompletion: { leaf: "fixture.private" },
        });
      }),
    );
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path)).toEqual(Buffer.from(bytes));
  },
);
