import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  BrowserTrustRefreshDeadline,
  type ProcessSpawnOptions,
  browserTrustClockMs,
} from "@lando/sdk/services";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { openBrowserTrust } from "../src/browser-trust-record.ts";
import { MKCERT_BIN, makeCa, makeCaHarness, makeFakeMkcertRunner, patchHostArtifact } from "./_fixtures.ts";
import { browserTrustState, privateFileAccess } from "./support/browser-trust-state.ts";
import { makeFakeCertutil } from "./support/fake-certutil.ts";

const fixture = async (partial: boolean) => {
  const harness = await makeCaHarness();
  const restore = patchHostArtifact(MKCERT_BIN);
  const cleanup = async () => {
    restore();
    await harness.cleanup();
  };
  try {
    const home = join(harness.root, "home");
    const dir = join(home, ".pki", "nssdb");
    const bin = join(harness.root, "bin-tools");
    await mkdir(bin);
    await writeFile(join(bin, process.platform === "win32" ? "certutil.cmd" : "certutil"), "", {
      mode: 0o755,
    });
    await mkdir(harness.caRoot);
    await writeFile(join(harness.caRoot, "rootCA.pem"), TEST_CERTIFICATES.rootA);
    const mkcert = makeFakeMkcertRunner({ caRoot: harness.caRoot });
    const certutil = makeFakeCertutil(
      { [dir]: [] },
      {
        fallback: mkcert.service,
        ...(partial ? { addError: "SEC_ERROR_TOKEN_NOT_LOGGED_IN" } : {}),
      },
    );
    const entered = Deferred.makeUnsafe<void>();
    const waiting = Deferred.makeUnsafe<void>();
    const store = browserTrustState(harness.root, makeStateStore({ privateFileAccess }));
    const stateStore: PluginStateStore = {
      ...store,
      open: (spec) =>
        store.open(spec).pipe(
          Effect.map((bucket) => ({
            ...bucket,
            mutate: (f) => Deferred.succeed(waiting, undefined).pipe(Effect.andThen(bucket.mutate(f))),
          })),
        ),
    };
    const run = (request: ProcessSpawnOptions) =>
      certutil.service
        .run(request)
        .pipe(
          Effect.tap(() =>
            request.args[0] === "-A"
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          ),
        );
    const { ca } = makeCa(
      harness,
      { calls: mkcert.calls, service: { ...certutil.service, run } },
      {
        env: { HOME: home, PATH: bin },
        hostTrustsPem: () => true,
        stateStore,
      },
    );
    if (ca.refreshTrust === undefined) throw new Error("Expected Linux browser refresh");
    return { dir, refresh: ca.refreshTrust, store, cleanup, entered, waiting, certutil };
  } catch (cause) {
    await cleanup();
    throw cause;
  }
};

test.each([
  { mode: "interrupt", partial: false },
  { mode: "interrupt", partial: true },
  { mode: "timeout", partial: false },
  { mode: "timeout", partial: true },
] as const)("certutil settles after $mode (partial import: $partial)", async ({ mode, partial }) => {
  const f = await fixture(partial);
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const start =
          mode === "interrupt"
            ? f.refresh
            : Effect.raceFirst(
                f.refresh,
                Deferred.await(f.entered).pipe(Effect.andThen(Effect.timeout(Effect.never, 0))),
              );
        const fiber = yield* start.pipe(Effect.forkChild);
        yield* Deferred.await(f.entered);
        if (mode === "interrupt") yield* Fiber.interrupt(fiber);
        expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
        const bucket = yield* openBrowserTrust(f.store);
        const stored = yield* bucket.get;
        expect(stored?.additions.map(({ directory }) => String(directory)) ?? []).toEqual(
          partial ? [] : [f.dir],
        );
        expect(f.certutil.entries(f.dir)?.map(({ pem }) => pem)).toEqual(
          partial ? [] : [TEST_CERTIFICATES.rootA],
        );
        expect(f.certutil.calls().map(({ args }) => args[0])).toEqual(partial ? ["-A", "-D"] : ["-A"]);
      }).pipe(Effect.timeout("4 seconds")),
    );
  } finally {
    await f.cleanup();
  }
});

test("interrupting a refresh waiting for the record lock does not wait for the holder or run certutil", async () => {
  const f = await fixture(false);
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const bucket = yield* openBrowserTrust(f.store);
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* bucket
          .mutate(() =>
            Deferred.succeed(held, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as({ _tag: "Keep", result: undefined } as const),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(held);
        const waiter = yield* f.refresh.pipe(Effect.forkChild);
        yield* Deferred.await(f.waiting);
        try {
          const stopping = yield* Fiber.interrupt(waiter).pipe(Effect.forkChild);
          yield* Fiber.join(stopping).pipe(Effect.timeout("500 millis"));
          expect(f.certutil.calls()).toEqual([]);
        } finally {
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
        }
      }),
    );
  } finally {
    await f.cleanup();
  }
});

test("refresh does not start an import when the activation has too little time left", async () => {
  const f = await fixture(false);
  try {
    const rows = await Effect.runPromise(
      Effect.gen(function* () {
        const now = yield* browserTrustClockMs;
        return yield* f.refresh.pipe(Effect.provideService(BrowserTrustRefreshDeadline, now + 500));
      }),
    );
    expect(rows).toMatchObject([{ location: f.dir, changed: false, reason: "refresh-time-limit" }]);
    expect(f.certutil.calls()).toEqual([]);
  } finally {
    await f.cleanup();
  }
});
