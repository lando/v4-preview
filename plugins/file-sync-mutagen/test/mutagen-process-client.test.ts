import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FailureRoleAnnotation, failureOutcomeFromCause } from "@lando/sdk/command-result";
import type { FileSyncDriftError, FileSyncStartError, FileSyncStopError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import { AbsolutePath, AppId, type FileSyncSessionSpec, PortablePath, ServiceName } from "@lando/sdk/schema";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Cause, Context, Effect, Exit, Schema } from "effect";

import {
  WINDOWS_LANDO_DOCKER_HOST,
  hasDurableMutagenOwnership,
  makePreparedWindowsMutagenProcessClient,
} from "../src/mutagen-process-client.ts";

import {
  fake,
  helper,
  id,
  name,
  privateFileAccess,
  session,
  source,
  spec,
} from "./support/mutagen-process.ts";

const PROMPTER_RACE = "unable to message prompter: prompter not found";

const sessionLedger = (stateStore: PluginStateStore) =>
  stateStore.open({
    namespace: "sessions",
    key: "mutagen.json",
    schema: Schema.Unknown,
    version: 1,
    codec: "json",
  });

describe("Mutagen process client", () => {
  test("creates by argv, inspects the unique ID and full config, and blocks on a healthy flush", async () => {
    const { client, calls } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    expect(calls.map((call) => call.args.slice(0, 2))).toEqual([
      ["sync", "list"],
      ["sync", "list"],
      ["sync", "create"],
      ["sync", "list"],
      ["sync", "list"],
      ["sync", "flush"],
      ["sync", "list"],
    ]);
    const create = calls.find((call) => call.args[1] === "create");
    expect(create).toBeDefined();
    if (create === undefined) throw new Error("Expected Mutagen create invocation.");
    expect(create.args).toContain(source);
    expect(create.args).toContain(`docker://${helper}/lando-data`);
    expect(create.args).toContain("--no-global-configuration");
    expect(create.args).toContain("--no-ignore-vcs");
    expect(create.env.MUTAGEN_DATA_DIRECTORY).toBe("C:\\lando\\data\\file-sync\\sessions");
    expect(create.env.DOCKER_HOST).toBe("npipe:////./pipe/podman-lando");
    expect(create.env.MUTAGEN_DOCKER_PATH).toBe("C:\\lando\\runtime");
    expect(create.env.PATH?.split(";")[0]).toBe("C:\\lando\\runtime");
    const listed = await Effect.runPromise(client.list);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.spec).toEqual(spec);
    await Effect.runPromise(client.flush(name));
    expect(calls.filter((call) => call.args[1] === "flush").every((call) => call.args[2] === id)).toBe(true);
    await Effect.runPromise(client.terminate(name));
    expect(calls.some((call) => call.args.join(" ") === `sync terminate ${id}`)).toBe(true);
  });

  test("refuses a same-named session whose ownership cannot be proven", async () => {
    const { client, calls } = fake({ preexisting: true });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    expect(exit._tag).toBe("Failure");
    expect(calls.some((call) => call.args[1] === "create")).toBe(false);
    expect(calls.some((call) => call.args[1] === "terminate")).toBe(false);
  });

  test("leaves an unverified ID untouched if inspection detects a changed endpoint", async () => {
    const { client, calls, current } = fake({ mismatch: true });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    expect(exit._tag).toBe("Failure");
    expect(calls.some((call) => call.args[1] === "terminate")).toBe(false);
    expect(current()).toHaveLength(1);
  });

  test("retains a committed session and its history when readiness detects a conflict", async () => {
    const { client, calls, current, stateStore } = fake({ unhealthy: true });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls.some((call) => call.args[1] === "terminate")).toBe(false);
    expect(current()).toHaveLength(1);
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(true);
  });
  test("rejects a persisted Docker host or context that points away from the selected runtime", async () => {
    const environments: ReadonlyArray<Readonly<Record<string, string>>> = [
      { DOCKER_HOST: "npipe:////./pipe/another-engine", DOCKER_CONTEXT: "" },
      { DOCKER_HOST: "npipe:////./pipe/podman-lando", DOCKER_CONTEXT: "remote" },
    ];
    for (const betaEnvironment of environments) {
      const { client, calls } = fake({ betaEnvironment });
      const exit = await Effect.runPromiseExit(client.create({ name, spec }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(calls.some((call) => call.args[1] === "flush")).toBe(false);
      expect(calls.some((call) => call.args[1] === "terminate")).toBe(false);
    }
  });

  test("reports the conflicted session without deleting its durable receipt", async () => {
    const { client, current, calls, stateStore } = fake({ unhealthy: true });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toMatchObject({
          _tag: "FileSyncDriftError",
          sessionRef: id,
          conflictedPaths: ["README.md"],
        });
        expect(failure.value.message).toContain(name);
        expect(failure.value.message).toContain("README.md");
        expect(failure.value.message).not.toContain("sensitive target details");
        expect(failure.value.remediation).toContain("C:\\lando\\data\\file-sync\\sessions");
      }
    }
    const listed = await Effect.runPromise(client.list);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.conflictedPaths).toEqual(["README.md"]);
    expect(listed[0]?.detail).toContain(id);
    expect(listed[0]?.detail).toContain("C:\\lando\\data\\file-sync\\sessions");
    expect(calls.some((call) => call.args[1] === "terminate")).toBe(false);
    expect(current()).toHaveLength(1);
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(true);
  });

  test("keeps a durable session and reports bounded Windows host transition paths through drain", async () => {
    const { client, calls, current, stateStore } = fake({
      alphaTransitionProblems: [
        { path: "../escape", error: "password=do-not-show" },
        { path: "C:/private", error: "password=do-not-show" },
        { path: "badpath", error: "password=do-not-show" },
        {
          path: "web/sites/default/files/php/twig/cache/.htaccess",
          error: "unable to remove file: Access is denied.",
        },
      ],
      excludedAlphaTransitionProblems: 56,
    });
    const create = await Effect.runPromiseExit(client.create({ name, spec }));
    expect(Exit.isFailure(create)).toBe(true);
    if (Exit.isFailure(create)) {
      const failure = Cause.findErrorOption(create.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toMatchObject({ _tag: "FileSyncStartError" });
        expect(failure.value.message).toContain(
          "60 Windows host (alpha) file update problems (access denied)",
        );
        expect(failure.value.message).toContain("web/sites/default/files/php/twig/cache/.htaccess");
        expect(failure.value.message).not.toContain("../escape");
        expect(failure.value.message).not.toContain("C:/private");
        expect(failure.value.message).not.toContain("password=do-not-show");
        expect(failure.value.remediation).toContain("read-only attributes");
      }
    }
    const drain = await Effect.runPromiseExit(client.drainApp(spec.app));
    expect(Exit.isFailure(drain)).toBe(true);
    if (Exit.isFailure(drain)) {
      const failure = Cause.findErrorOption(drain.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toMatchObject({ _tag: "FileSyncStopError", sessionRef: id });
        expect(failure.value.message).toContain("Windows host (alpha)");
        expect(failure.value.remediation).toContain("read-only attributes");
      }
    }
    expect(calls.some((call) => call.args[1] === "terminate")).toBe(false);
    expect(current()).toHaveLength(1);
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(true);
  }, 15_000);
  test("identifies container helper transition failures without quoting daemon error text", async () => {
    const { client } = fake({
      betaTransitionProblems: [{ path: "public/files/image.png", error: "credential=do-not-show" }],
    });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value.message).toContain("container helper (beta) file update problem");
        expect(failure.value.message).toContain("public/files/image.png");
        expect(failure.value.message).not.toContain("do-not-show");
        expect(failure.value.remediation).toContain(helper);
        expect(failure.value.remediation).not.toContain("attributes and access permissions");
      }
    }
  });

  test("classifies disk-full transition failures without exposing raw daemon text", async () => {
    const { client } = fake({
      betaTransitionProblems: [
        { path: "public/files/image.png", error: "no space left on device; token=secret" },
      ],
    });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value.message).toContain("insufficient disk space");
        expect(failure.value.message).not.toContain("token=secret");
        expect(failure.value.remediation).toContain("Free space on the affected container volume");
        expect(failure.value.remediation).not.toContain("access permissions");
      }
    }
  });

  test("omits unsafe daemon conflict roots from structured diagnostics", async () => {
    const { client } = fake({
      unhealthy: true,
      conflicts: [
        { root: "../escape" },
        { root: "C:\\private" },
        { root: "C:/private" },
        { root: "bad\npath" },
        { root: "safe/file.txt" },
      ],
    });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toMatchObject({
          _tag: "FileSyncDriftError",
          sessionRef: id,
          conflictedPaths: ["safe/file.txt"],
        });
        expect(failure.value.message).not.toContain("../escape");
        expect(failure.value.message).not.toContain("C:\\private");
        expect(failure.value.message).not.toContain("C:/private");
        expect(failure.value.message).not.toContain("bad\npath");
      }
    }
  });

  test("recovers a committed session across clients and removes its receipt after verified termination", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-mutagen-ledger-"));
    try {
      const firstState = makePluginStateStore(
        makeStateStore({ privateFileAccess }),
        AbsolutePath.make(stateDir),
        privateFileAccess,
      );
      const { client, reopen, calls } = fake({ stateStore: firstState });
      await Effect.runPromise(client.create({ name, spec }));
      const secondState = makePluginStateStore(
        makeStateStore({ privateFileAccess }),
        AbsolutePath.make(stateDir),
        privateFileAccess,
      );
      const second = reopen(secondState);
      expect((await Effect.runPromise(second.list)).map((item) => item.name)).toEqual([name]);
      await Effect.runPromise(second.create({ name, spec }));
      expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
      await Effect.runPromise(second.terminate(name));
      expect(await Effect.runPromise(reopen().list)).toEqual([]);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("newer ledger envelope versions block creation without touching daemon sessions or durable state", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-mutagen-unknown-ledger-"));
    try {
      const stateStore = makePluginStateStore(
        makeStateStore({ privateFileAccess }),
        AbsolutePath.make(stateDir),
        privateFileAccess,
      );
      const unknown = await Effect.runPromise(
        stateStore.open({
          namespace: "sessions",
          key: "mutagen.json",
          schema: Schema.Struct({ sessions: Schema.Array(Schema.Unknown) }),
          version: 99,
          codec: "json",
        }),
      );
      const original = { sessions: [{ legacy: "unrecognized ownership" }] };
      await Effect.runPromise(unknown.set(original));
      const { client, calls, targetResolutions } = fake({ stateStore });

      const ownership = await Effect.runPromiseExit(hasDurableMutagenOwnership(stateStore));
      expect(Exit.isFailure(ownership)).toBe(true);
      if (Exit.isFailure(ownership)) {
        const failure = Cause.findErrorOption(ownership.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value.remediation).toMatch(/newer Lando|upgrade/i);
          expect(failure.value.remediation).not.toMatch(/corrupt|remove the|move it aside/i);
          expect(failure.value.cause).toMatchObject({
            reason: "newer-version",
            storedVersion: 99,
            supportedVersion: 1,
          });
        }
      }
      expect(Exit.isFailure(await Effect.runPromiseExit(client.create({ name, spec })))).toBe(true);
      expect(Exit.isFailure(await Effect.runPromiseExit(client.list))).toBe(true);
      expect(Exit.isFailure(await Effect.runPromiseExit(client.terminate(name)))).toBe(true);
      expect(calls).toEqual([]);
      expect(targetResolutions()).toBe(0);
      expect(await Effect.runPromise(unknown.get)).toEqual(original);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("a version change blocks reuse and termination of a previously owned session", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-mutagen-version-change-"));
    try {
      const stateStore = makePluginStateStore(
        makeStateStore({ privateFileAccess }),
        AbsolutePath.make(stateDir),
        privateFileAccess,
      );
      const { client, reopen, calls, current } = fake({ stateStore });
      await Effect.runPromise(client.create({ name, spec }));
      const previous = await Effect.runPromise(
        stateStore.open({
          namespace: "sessions",
          key: "mutagen.json",
          schema: Schema.Struct({ sessions: Schema.Array(Schema.Unknown) }),
          version: 1,
          codec: "json",
        }),
      );
      const original = await Effect.runPromise(previous.get);
      expect(original?.sessions).toHaveLength(1);
      if (original === null) throw new Error("Expected a committed ownership receipt.");
      const unknown = await Effect.runPromise(
        stateStore.open({
          namespace: "sessions",
          key: "mutagen.json",
          schema: Schema.Struct({ sessions: Schema.Array(Schema.Unknown) }),
          version: 99,
          codec: "json",
        }),
      );
      await Effect.runPromise(unknown.set(original));
      const before = calls.length;

      expect(Exit.isFailure(await Effect.runPromiseExit(reopen().create({ name, spec })))).toBe(true);
      expect(Exit.isFailure(await Effect.runPromiseExit(reopen().terminate(name)))).toBe(true);
      expect(Exit.isFailure(await Effect.runPromiseExit(reopen().drainApp(spec.app)))).toBe(true);
      expect(Exit.isFailure(await Effect.runPromiseExit(reopen().disposeApp(spec.app)))).toBe(true);
      expect(calls).toHaveLength(before);
      expect(current()).toHaveLength(1);
      expect(await Effect.runPromise(unknown.get)).toEqual(original);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
  test("ownership query reads durable receipts without running Mutagen", async () => {
    const stateStore = makePluginStateStore(
      makeTestStateStore().service,
      AbsolutePath.make("/tmp/mutagen-ownership-query"),
      privateFileAccess,
    );
    const { client, calls } = fake({ stateStore });
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore))).toBe(false);
    await Effect.runPromise(client.create({ name, spec }));
    const before = calls.length;
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore))).toBe(true);
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(true);
    expect(
      await Effect.runPromise(
        hasDurableMutagenOwnership(stateStore, { ...spec.app, id: AppId.make("other") }),
      ),
    ).toBe(false);
    expect(calls).toHaveLength(before);
  });

  test("ownership query matches a receipt recorded under a realpath-equivalent root", async () => {
    const canonical = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-mutagen-eq-"))));
    const legacy = AbsolutePath.make(`${canonical}-short`);
    await symlink(canonical, legacy);
    const stateStore = makePluginStateStore(
      makeTestStateStore().service,
      AbsolutePath.make("/tmp/mutagen-ownership-legacy"),
      privateFileAccess,
    );
    const legacySpec = { ...spec, app: { ...spec.app, root: legacy }, source: legacy };
    const ledger = await Effect.runPromise(
      stateStore.open({
        namespace: "sessions",
        key: "mutagen.json",
        schema: Schema.Struct({ sessions: Schema.Array(Schema.Unknown) }),
        version: 1,
        codec: "json",
      }),
    );
    await Effect.runPromise(
      ledger.set({
        sessions: [
          {
            phase: "committed",
            identifier: id,
            name,
            spec: legacySpec,
            target: { containerId: helper, path: "/lando-data" },
            dataDir: "C:\\lando\\data\\file-sync\\sessions",
            dockerHost: "npipe:////./pipe/podman-lando",
          },
        ],
      }),
    );
    try {
      expect(
        await Effect.runPromise(hasDurableMutagenOwnership(stateStore, { ...spec.app, root: canonical })),
      ).toBe(true);
    } finally {
      await rm(legacy, { force: true });
      await rm(canonical, { recursive: true, force: true });
    }
  });

  test("create reuses a receipt whose root is realpath-equivalent to the planned source", async () => {
    const canonical = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-mutagen-eq-"))));
    const legacy = AbsolutePath.make(`${canonical}-short`);
    await symlink(canonical, legacy);
    const stateDir = await mkdtemp(join(tmpdir(), "lando-mutagen-eq-ledger-"));
    const stateStore = makePluginStateStore(
      makeStateStore({ privateFileAccess }),
      AbsolutePath.make(stateDir),
      privateFileAccess,
    );
    const { client, calls, setCurrent } = fake({ stateStore });
    const legacySpec = { ...spec, app: { ...spec.app, root: legacy }, source: legacy };
    const plannedSpec = { ...spec, app: { ...spec.app, root: canonical }, source: canonical };
    const ledger = await Effect.runPromise(
      stateStore.open({
        namespace: "sessions",
        key: "mutagen.json",
        schema: Schema.Struct({ sessions: Schema.Array(Schema.Unknown) }),
        version: 1,
        codec: "json",
      }),
    );
    await Effect.runPromise(
      ledger.set({
        sessions: [
          {
            phase: "committed",
            identifier: id,
            name,
            spec: legacySpec,
            target: { containerId: helper, path: "/lando-data" },
            dataDir: "C:\\lando\\data\\file-sync\\sessions",
            dockerHost: "npipe:////./pipe/podman-lando",
          },
        ],
      }),
    );
    setCurrent([
      session({
        alpha: { protocol: "local", path: String(canonical), connected: true },
      }),
    ]);
    try {
      await Effect.runPromise(client.create({ name, spec: plannedSpec }));
      expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(0);
      expect(calls.some((call) => call.args[1] === "flush")).toBe(true);
    } finally {
      await rm(legacy, { force: true });
      await rm(canonical, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("a daemon session without a receipt makes list fail closed", async () => {
    const { client, calls } = fake({ preexisting: true });
    expect(Exit.isFailure(await Effect.runPromiseExit(client.list))).toBe(true);
    expect(calls.some((call) => call.args[1] === "terminate")).toBe(false);
  });

  test("retries a failed create from a fresh client after proving daemon absence", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "lando-mutagen-retry-"));
    try {
      const firstState = makePluginStateStore(
        makeStateStore({ privateFileAccess }),
        AbsolutePath.make(stateDir),
        privateFileAccess,
      );
      const { client, reopen, calls } = fake({ failCreateOnce: true, stateStore: firstState });
      expect(Exit.isFailure(await Effect.runPromiseExit(client.create({ name, spec })))).toBe(true);
      expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
      const secondState = makePluginStateStore(
        makeStateStore({ privateFileAccess }),
        AbsolutePath.make(stateDir),
        privateFileAccess,
      );
      const fresh = reopen(secondState);
      expect(await Effect.runPromise(fresh.list)).toEqual([]);
      await Effect.runPromise(fresh.create({ name, spec }));
      expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(2);
      expect((await Effect.runPromise(fresh.list)).map((item) => item.name)).toEqual([name]);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test.each(["list", "create"] as const)(
    "%s adopts an interrupted create without creating a second session",
    async (operation) => {
      // Given: the daemon created the session but the client never committed its ID.
      const { client, reopen, calls, current, stateStore } = fake({ ambiguousId: true });
      expect(Exit.isFailure(await Effect.runPromiseExit(client.create({ name, spec })))).toBe(true);
      expect(current()).toHaveLength(1);
      const ledger = await Effect.runPromise(
        stateStore.open({
          namespace: "sessions",
          key: "mutagen.json",
          schema: Schema.Unknown,
          version: 1,
          codec: "json",
        }),
      );
      // When: a fresh client resumes through either public entry point.
      const fresh = reopen();
      await Effect.runPromise(
        operation === "list" ? fresh.list.pipe(Effect.asVoid) : fresh.create({ name, spec }),
      );
      // Then: the observed ID is durable and no duplicate create occurs.
      expect(await Effect.runPromise(ledger.get)).toMatchObject({
        sessions: [{ phase: "committed", identifier: id, name, spec }],
      });
      expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
      expect(calls.some((call) => call.args[1] === "terminate")).toBe(false);
    },
  );

  test("clears an interrupted create with no daemon session before creating", async () => {
    // Given: create failed before creating a daemon session.
    const { client, reopen, calls } = fake({ failCreateOnce: true });
    expect(Exit.isFailure(await Effect.runPromiseExit(client.create({ name, spec })))).toBe(true);
    // When: create is retried directly, without listing first.
    await Effect.runPromise(reopen().create({ name, spec }));
    // Then: one retry creates the sole owned session.
    expect((await Effect.runPromise(reopen().list)).map((entry) => entry.name)).toEqual([name]);
    expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(2);
  });

  test("retries sync create once after a daemon prompter race and commits the preparing receipt", async () => {
    const stateStore = makePluginStateStore(
      makeTestStateStore().service,
      AbsolutePath.make("/tmp/mutagen-prompter-retry-success"),
      privateFileAccess,
    );
    const attemptReceipts: unknown[] = [];
    const { client, calls } = fake({
      stateStore,
      createFailures: [{ exitCode: 1, stdout: "", stderr: PROMPTER_RACE }],
      onCreateAttempt: () =>
        Effect.gen(function* () {
          const ledger = yield* sessionLedger(stateStore);
          attemptReceipts.push(yield* ledger.get);
        }).pipe(Effect.orDie),
    });
    await Effect.runPromise(client.create({ name, spec }));
    expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(2);
    const preparing = { sessions: [{ phase: "preparing", name }] };
    expect(attemptReceipts).toMatchObject([preparing, preparing]);
    const ledger = await Effect.runPromise(sessionLedger(stateStore));
    expect(await Effect.runPromise(ledger.get)).toMatchObject({
      sessions: [{ phase: "committed", identifier: id, name }],
    });
  });

  test("fails closed when the retry also races, keeping the first race as a peer", async () => {
    const { client, calls, stateStore } = fake({
      createFailures: [
        { exitCode: 1, stdout: "", stderr: PROMPTER_RACE },
        { exitCode: 1, stdout: "", stderr: PROMPTER_RACE },
      ],
    });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    if (!Exit.isFailure(exit)) throw new Error("Expected create to fail.");
    expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(2);
    const outcome = failureOutcomeFromCause(exit.cause);
    expect(outcome.error).toMatchObject({ _tag: "FileSyncStartError" });
    expect(outcome.additionalErrors).toMatchObject([{ role: "peer", error: { _tag: "FileSyncStartError" } }]);
    expect(
      exit.cause.reasons.map((reason) =>
        Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
      ),
    ).toEqual([undefined, "peer"]);
    const ledger = await Effect.runPromise(sessionLedger(stateStore));
    expect(await Effect.runPromise(ledger.get)).toMatchObject({
      sessions: [{ phase: "preparing", name }],
    });
  });

  test("adopts an exactly matching session that a raced create saved, without retrying", async () => {
    const { client, calls, stateStore } = fake({
      createFailures: [{ exitCode: 1, stdout: "", stderr: PROMPTER_RACE, persistSession: true }],
    });
    await Effect.runPromise(client.create({ name, spec }));
    expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
    const ledger = await Effect.runPromise(sessionLedger(stateStore));
    expect(await Effect.runPromise(ledger.get)).toMatchObject({
      sessions: [{ phase: "committed", identifier: id, name }],
    });
  });

  test("fails closed when a raced create saved a session with a different configuration", async () => {
    const { client, calls, stateStore } = fake({
      mismatch: true,
      createFailures: [{ exitCode: 1, stdout: "", stderr: PROMPTER_RACE, persistSession: true }],
    });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    if (!Exit.isFailure(exit)) throw new Error("Expected create to fail.");
    expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
    const outcome = failureOutcomeFromCause(exit.cause);
    expect(outcome.error).toMatchObject({ _tag: "FileSyncStartError" });
    expect(outcome.additionalErrors).toMatchObject([{ role: "peer", error: { _tag: "FileSyncStartError" } }]);
    const ledger = await Effect.runPromise(sessionLedger(stateStore));
    expect(await Effect.runPromise(ledger.get)).toMatchObject({
      sessions: [{ phase: "preparing", name }],
    });
  });

  test("does not retry when a raced create leaves an unowned session on the prepared source", async () => {
    let setCurrent: ((value: Array<Record<string, unknown>>) => void) | undefined;
    const fixture = fake({
      createFailures: [{ exitCode: 1, stdout: "", stderr: PROMPTER_RACE }],
      onCreateAttempt: () =>
        Effect.sync(() => setCurrent?.([session({ identifier: "sync_Other789", name: "someone-else" })])),
    });
    setCurrent = fixture.setCurrent;
    const exit = await Effect.runPromiseExit(fixture.client.create({ name, spec }));
    if (!Exit.isFailure(exit)) throw new Error("Expected create to fail.");
    expect(fixture.calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
    const outcome = failureOutcomeFromCause(exit.cause);
    expect(outcome.error).toMatchObject({ _tag: "FileSyncStartError", sessionSpec: spec });
    expect(outcome.additionalErrors).toMatchObject([{ role: "peer", error: { _tag: "FileSyncStartError" } }]);
    const ledger = await Effect.runPromise(sessionLedger(fixture.stateStore));
    expect(await Effect.runPromise(ledger.get)).toMatchObject({
      sessions: [{ phase: "preparing", name }],
    });
  });

  test("keeps an interrupted retry an interruption", async () => {
    const { client, stateStore } = fake({
      createFailures: [{ exitCode: 1, stdout: "", stderr: PROMPTER_RACE }],
      onCreateAttempt: (attempt) => (attempt === 2 ? Effect.interrupt : Effect.void),
    });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    if (!Exit.isFailure(exit)) throw new Error("Expected create to be interrupted.");
    expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    const ledger = await Effect.runPromise(sessionLedger(stateStore));
    expect(await Effect.runPromise(ledger.get)).toMatchObject({
      sessions: [{ phase: "preparing", name }],
    });
  });

  test("does not retry create for other stderr", async () => {
    const { client, calls, stateStore } = fake({
      createFailures: [{ exitCode: 1, stdout: "", stderr: "create failed before session creation" }],
    });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    if (!Exit.isFailure(exit)) throw new Error("Expected create to fail.");
    expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
    const outcome = failureOutcomeFromCause(exit.cause);
    expect(outcome.error).toMatchObject({ _tag: "FileSyncStartError" });
    expect(outcome.additionalErrors).toEqual([]);
    const ledger = await Effect.runPromise(sessionLedger(stateStore));
    expect(await Effect.runPromise(ledger.get)).toMatchObject({
      sessions: [{ phase: "preparing", name }],
    });
  });

  test("fails closed without retry when inspectAll fails after a prompter race", async () => {
    const { client, calls, stateStore } = fake({
      createFailures: [{ exitCode: 1, stdout: "", stderr: PROMPTER_RACE }],
      failListAfterCreate: true,
    });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    if (!Exit.isFailure(exit)) throw new Error("Expected create to fail.");
    expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
    const outcome = failureOutcomeFromCause(exit.cause);
    expect(outcome.error).toMatchObject({ _tag: "FileSyncStartError" });
    expect(outcome.additionalErrors).toMatchObject([{ role: "peer", error: { _tag: "FileSyncStartError" } }]);
    expect(
      exit.cause.reasons.map((reason) =>
        Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
      ),
    ).toEqual([undefined, "peer"]);
    const ledger = await Effect.runPromise(sessionLedger(stateStore));
    expect(await Effect.runPromise(ledger.get)).toMatchObject({
      sessions: [{ phase: "preparing", name }],
    });
  });

  test("does not retry or label a pause failure as a prompter race", async () => {
    const { client, calls } = fake({ failPauseOnce: true, pauseFailureStderr: PROMPTER_RACE });
    await Effect.runPromise(client.create({ name, spec }));

    const exit = await Effect.runPromiseExit(client.pause(name));

    if (!Exit.isFailure(exit)) throw new Error("Expected pause to fail.");
    expect(calls.filter((call) => call.args[1] === "pause")).toHaveLength(1);
    const error = Cause.findErrorOption(exit.cause);
    if (error._tag !== "Some") throw new Error("Expected a typed pause failure.");
    expect(error.value).toMatchObject({ _tag: "FileSyncStopError", outputTail: PROMPTER_RACE });
    expect(error.value.message).not.toMatch(/prompter/i);
  });

  test("reports Mutagen's stderr only as a redacted output tail", async () => {
    const secret = "super-secret-token";
    const stderr = `Error: unable to connect to beta: token=${secret} was rejected`;
    const { client } = fake({ createFailures: [{ exitCode: 1, stdout: "", stderr }] });
    const exit = await Effect.runPromiseExit(client.create({ name, spec }));
    if (!Exit.isFailure(exit)) throw new Error("Expected create to fail.");
    const error = failureOutcomeFromCause(exit.cause).error as FileSyncStartError;
    expect(error.outputTail).toContain("unable to connect to beta");
    expect(Bun.inspect(error)).not.toContain(secret);
    expect(`${error.message} ${error.remediation}`).not.toContain("unable to connect to beta");
  });

  test("clears an interrupted sibling create that shares a committed session's source", async () => {
    // Given: one committed app-mount session and a sibling create, for the same app root,
    // that was interrupted before Mutagen created anything.
    const { client, reopen, stateStore, calls } = fake({ ambiguousId: true });
    expect(Exit.isFailure(await Effect.runPromiseExit(client.create({ name, spec })))).toBe(true);
    const ledger = await Effect.runPromise(
      stateStore.open({
        namespace: "sessions",
        key: "mutagen.json",
        schema: Schema.Unknown,
        version: 1,
        codec: "json",
      }),
    );
    const receipt = {
      name,
      spec,
      target: { containerId: helper, path: "/lando-data" },
      dataDir: "C:\\lando\\data\\file-sync\\sessions",
      dockerHost: WINDOWS_LANDO_DOCKER_HOST,
    };
    await Effect.runPromise(
      ledger.set({
        sessions: [
          { ...receipt, phase: "committed", identifier: id },
          {
            ...receipt,
            phase: "preparing",
            name: "sibling-attempt",
            spec: { ...spec, service: "appserver" },
            target: { containerId: "sibling-helper", path: "/lando-data" },
          },
        ],
      }),
    );
    // When: a fresh client lists the app's sessions.
    const listed = await Effect.runPromise(reopen().list);
    // Then: the committed session stays owned and the trace-free sibling receipt is dropped.
    expect(listed.map((entry) => entry.name)).toEqual([name]);
    expect(await Effect.runPromise(ledger.get)).toMatchObject({
      sessions: [{ phase: "committed", identifier: id, name }],
    });
    expect(calls.filter((call) => call.args[1] === "terminate")).toHaveLength(0);
  });

  for (const operation of [
    "list",
    "create",
    "invalidateAppDrain",
    "drainApp",
    "disposeApp",
    "disposalPhase",
  ] as const) {
    test.each(["config", "duplicate", "extra", "source", "helper", "daemon"] as const)(
      `${operation} fails closed with unchanged ledger when interrupted create has %s mismatch`,
      async (mismatch) => {
        // Given: a preparing receipt with ambiguous or foreign daemon evidence.
        const { client, reopen, calls, current, setCurrent, stateStore } = fake({ ambiguousId: true });
        expect(Exit.isFailure(await Effect.runPromiseExit(client.create({ name, spec })))).toBe(true);
        const ledger = await Effect.runPromise(
          stateStore.open({
            namespace: "sessions",
            key: "mutagen.json",
            schema: Schema.Unknown,
            version: 1,
            codec: "json",
          }),
        );
        switch (mismatch) {
          case "config":
            setCurrent([session({ mode: "one-way-replica" })]);
            break;
          case "duplicate":
            setCurrent([session(), session({ identifier: "sync_Duplicate" })]);
            break;
          case "extra":
            setCurrent([...current(), session({ name: "unowned", identifier: "sync_Unowned" })]);
            break;
          case "source":
            setCurrent([session({ name: "other-name" })]);
            break;
          case "helper":
            setCurrent([session({ name: "other-name", alpha: { protocol: "local", path: "C:\\other" } })]);
            break;
          case "daemon":
            await Effect.runPromise(
              ledger.set({
                sessions: [
                  {
                    phase: "preparing",
                    name,
                    spec,
                    target: { containerId: helper, path: "/lando-data" },
                    dataDir: "C:\\other-daemon",
                    dockerHost: WINDOWS_LANDO_DOCKER_HOST,
                  },
                ],
              }),
            );
            break;
        }
        const before = await Effect.runPromise(ledger.get);
        const callCount = calls.length;
        const fresh = reopen();
        // When: any reconciliation entry point is invoked.
        const action: Effect.Effect<unknown, FileSyncStartError | FileSyncDriftError | FileSyncStopError> =
          operation === "list"
            ? fresh.list
            : operation === "create"
              ? fresh.create({ name, spec })
              : fresh[operation](spec.app);
        const exit = await Effect.runPromiseExit(action);
        // Then: a tagged error leaves ownership and daemon state untouched.
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const failure = Cause.findErrorOption(exit.cause);
          expect(failure).toMatchObject({
            _tag: "Some",
            value: {
              _tag:
                operation === "drainApp" || operation === "disposeApp" || operation === "disposalPhase"
                  ? "FileSyncStopError"
                  : "FileSyncStartError",
            },
          });
        }
        expect(await Effect.runPromise(ledger.get)).toEqual(before);
        expect(calls.slice(callCount).every((call) => call.args[1] === "list")).toBe(true);
      },
    );
  }

  for (const operation of ["invalidateAppDrain", "drainApp", "disposeApp", "disposalPhase"] as const) {
    test.each(["adopt", "clear"] as const)(`${operation}: %s preparing receipt`, async (recovery) => {
      // Given: a live session and either its preparing receipt or an absent sibling attempt.
      const { client, reopen, stateStore, calls, setCurrent } = fake({ ambiguousId: true });
      expect(Exit.isFailure(await Effect.runPromiseExit(client.create({ name, spec })))).toBe(true);
      const ledger = await Effect.runPromise(
        stateStore.open({
          namespace: "sessions",
          key: "mutagen.json",
          schema: Schema.Unknown,
          version: 1,
          codec: "json",
        }),
      );
      const receipt = {
        name,
        spec,
        target: { containerId: helper, path: "/lando-data" },
        dataDir: "C:\\lando\\data\\file-sync\\sessions",
        dockerHost: WINDOWS_LANDO_DOCKER_HOST,
      };
      await Effect.runPromise(
        ledger.set({
          sessions:
            recovery === "adopt"
              ? [{ ...receipt, phase: "preparing" }]
              : [
                  { ...receipt, phase: "committed", identifier: id },
                  {
                    ...receipt,
                    phase: "preparing",
                    name: "absent-attempt",
                    spec: { ...spec, source: AbsolutePath.make("C:\\other-source") },
                    target: { containerId: "absent-helper", path: "/lando-data" },
                  },
                ],
          ...(operation === "disposeApp"
            ? { appDrains: [{ app: spec.app, phase: "drained", identifiers: [id] }] }
            : {}),
        }),
      );
      if (operation === "disposeApp") setCurrent([session({ paused: true })]);
      // When: lifecycle recovery runs directly, without a preceding list/create.
      const action: Effect.Effect<unknown, FileSyncStartError | FileSyncStopError> = reopen()[operation](
        spec.app,
      );
      const result = await Effect.runPromise(action);
      // Then: the operation completes with the same live ID, or its disposal tombstone.
      expect(await Effect.runPromise(ledger.get)).toMatchObject({
        sessions: [
          {
            phase: operation === "disposeApp" ? "disposed" : "committed",
            identifier: id,
          },
        ],
      });
      if (operation === "disposalPhase") expect(result).toBe("active");
      expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
      expect(calls.filter((call) => call.args[1] === "terminate")).toHaveLength(
        operation === "disposeApp" ? 1 : 0,
      );
    });
  }

  test("rejects changed daemon metadata on a recovered receipt before mutation", async () => {
    const { client, reopen, calls, setCurrent } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    setCurrent([session({ identifier: "sync_Foreign" })]);
    expect(Exit.isFailure(await Effect.runPromiseExit(reopen().flush(name)))).toBe(true);
    expect(Exit.isFailure(await Effect.runPromiseExit(reopen().terminate(name)))).toBe(true);
    expect(calls.filter((call) => call.args[1] === "terminate")).toHaveLength(0);
  });

  test("first start invalidation leaves an empty ledger ready for create and drain", async () => {
    const { client, calls } = fake();
    await Effect.runPromise(client.invalidateAppDrain(spec.app));
    expect(calls).toEqual([]);
    await Effect.runPromise(client.create({ name, spec }));
    await Effect.runPromise(client.drainApp(spec.app));
    expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
    expect(calls.filter((call) => call.args[1] === "pause")).toHaveLength(1);
  });

  test("a restart can replace a drained session set after invalidation", async () => {
    const { client, calls, current } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    await Effect.runPromise(client.drainApp(spec.app));
    await Effect.runPromise(client.invalidateAppDrain(spec.app));
    await Effect.runPromise(client.terminate(name));
    const replacementName = "cms-web-replacement";
    await Effect.runPromise(client.create({ name: replacementName, spec }));
    await Effect.runPromise(client.drainApp(spec.app));
    expect(current()[0]?.identifier).toBe("sync_New456");
    expect(current()[0]?.paused).toBe(true);
    expect(calls.filter((call) => call.args[1] === "flush").at(-1)?.args[2]).toBe("sync_New456");
  });

  test("invalidation refuses a stale drain with no sessions", async () => {
    const { client, stateStore, calls } = fake();
    const ledger = await Effect.runPromise(
      stateStore.open({
        namespace: "sessions",
        key: "mutagen.json",
        schema: Schema.Unknown,
        version: 1,
        codec: "json",
      }),
    );
    await Effect.runPromise(
      ledger.set({
        sessions: [],
        appDrains: [{ app: spec.app, phase: "drained", identifiers: [id] }],
      }),
    );
    expect(Exit.isFailure(await Effect.runPromiseExit(client.invalidateAppDrain(spec.app)))).toBe(true);
    expect(calls).toEqual([]);
  });

  test("drained state blocks direct mutation before resolver or daemon calls", async () => {
    const { client, calls, targetResolutions, current, stateStore } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    await Effect.runPromise(client.drainApp(spec.app));
    const before = calls.length;
    const resolutions = targetResolutions();
    expect(Exit.isFailure(await Effect.runPromiseExit(client.create({ name, spec })))).toBe(true);
    expect(Exit.isFailure(await Effect.runPromiseExit(client.flush(name)))).toBe(true);
    expect(Exit.isFailure(await Effect.runPromiseExit(client.pause(name)))).toBe(true);
    expect(Exit.isFailure(await Effect.runPromiseExit(client.resume(name)))).toBe(true);
    expect(Exit.isFailure(await Effect.runPromiseExit(client.terminate(name)))).toBe(true);
    expect(calls).toHaveLength(before);
    expect(targetResolutions()).toBe(resolutions);
    expect(current()[0]?.paused).toBe(true);
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(true);
    await Effect.runPromise(client.invalidateAppDrain(spec.app));
    await Effect.runPromise(client.resume(name));
    expect(calls.at(-1)?.args).toEqual(["sync", "resume", id]);
  });

  test("repeated app drains resume, reflush, and pause the exact ID", async () => {
    const { client, calls, current } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    await Effect.runPromise(client.invalidateAppDrain(spec.app));
    await Effect.runPromise(client.drainApp(spec.app));
    expect(current()[0]?.paused).toBe(true);
    const before = calls.length;
    await Effect.runPromise(client.drainApp(spec.app));
    expect(
      calls
        .slice(before)
        .filter((call) => call.args[1] === "resume")
        .map((call) => call.args[2]),
    ).toEqual([id]);
    expect(
      calls
        .slice(before)
        .filter((call) => call.args[1] === "flush")
        .map((call) => call.args[2]),
    ).toEqual([id]);
    expect(current()[0]?.paused).toBe(true);
  });

  // What Mutagen reports for a session whose helper container restarted with its machine.
  const disconnect = ({ current, setCurrent }: ReturnType<typeof fake>, status: string) =>
    setCurrent(
      current().map((entry) => ({
        ...entry,
        status,
        alpha: { ...(entry.alpha as object), connected: false },
        beta: { ...(entry.beta as object), connected: false },
      })),
    );

  test.each(["disconnected", "connecting-alpha", "connecting-beta"])(
    "a drain and a flush reconnect a session that is %s",
    async (status) => {
      const mutagen = fake();
      await Effect.runPromise(mutagen.client.create({ name, spec }));
      disconnect(mutagen, status);
      await Effect.runPromise(mutagen.client.flush(name));
      disconnect(mutagen, status);
      await Effect.runPromise(mutagen.client.drainApp(spec.app));
      expect(mutagen.current()[0]?.paused).toBe(true);
    },
  );

  test.each([
    ["disconnected", "running"],
    ["connecting-beta", "running"],
    ["halted-on-root-emptied", "errored"],
  ])("lists a session that is %s after a lost connection as %s", async (status, expected) => {
    const mutagen = fake();
    await Effect.runPromise(mutagen.client.create({ name, spec }));
    disconnect(mutagen, status);
    mutagen.setCurrent(mutagen.current().map((entry) => ({ ...entry, lastError: "connection lost" })));
    const [listed] = await Effect.runPromise(mutagen.client.list);
    expect(listed?.status).toBe(expected as "running" | "errored");
  });

  test("a drain fails before pausing when the session cannot reconnect", async () => {
    const mutagen = fake({ failReconnect: true });
    await Effect.runPromise(mutagen.client.create({ name, spec }));
    disconnect(mutagen, "connecting-beta");
    const drain = await Effect.runPromiseExit(mutagen.client.drainApp(spec.app));
    expect(Exit.isFailure(drain)).toBe(true);
    expect(mutagen.current()[0]?.paused).toBe(false);
  });

  test.each([
    ["halted-on-root-emptied", "emptied"],
    ["halted-on-root-deletion", "deleted"],
    ["halted-on-root-type-change", "replaced"],
  ])("a session Mutagen halted for safety (%s) says why and is left alone", async (status, reason) => {
    const mutagen = fake();
    await Effect.runPromise(mutagen.client.create({ name, spec }));
    disconnect(mutagen, status);
    const before = mutagen.calls.length;
    // Destroy and start read the disposal phase before they change anything; stop drains.
    const refusals: ReadonlyArray<
      Effect.Effect<{ readonly message: string; readonly remediation: string }, unknown>
    > = [
      Effect.flip(mutagen.client.disposalPhase(spec.app)),
      Effect.flip(mutagen.client.flush(name)),
      Effect.flip(mutagen.client.drainApp(spec.app)),
    ];
    for (const refusal of refusals) {
      const failure = await Effect.runPromise(refusal);
      expect(failure.message).toContain(reason);
      expect(failure.message).toContain("only copy");
      expect(failure.remediation).toContain("volumes");
      expect(failure.remediation).not.toMatch(/mutagen|retry|try again/iu);
    }
    const [listed] = await Effect.runPromise(mutagen.client.list);
    expect(listed?.status).toBe("errored");
    expect(listed?.detail).toContain("only copy");
    expect(new Set(mutagen.calls.slice(before).map((call) => call.args[1]))).toEqual(new Set(["list"]));
  });

  test("a pause interrupted after mutation leaves preparing state and a later drain retries", async () => {
    const { client, reopen, calls, current } = fake({ failPauseOnce: true });
    await Effect.runPromise(client.create({ name, spec }));
    expect(Exit.isFailure(await Effect.runPromiseExit(client.drainApp(spec.app)))).toBe(true);
    expect(current()[0]?.paused).toBe(true);
    await Effect.runPromise(reopen().drainApp(spec.app));
    expect(calls.filter((call) => call.args[1] === "flush")).toHaveLength(3);
    expect(current()[0]?.paused).toBe(true);
  });

  test("partial disposal retains exact ID and retries without losing ownership", async () => {
    const { client, reopen, stateStore, calls, current } = fake({ failTerminateOnce: true });
    await Effect.runPromise(client.create({ name, spec }));
    await Effect.runPromise(client.drainApp(spec.app));
    expect(Exit.isFailure(await Effect.runPromiseExit(client.disposeApp(spec.app)))).toBe(true);
    expect(current()).toHaveLength(1);
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(true);
    await Effect.runPromise(reopen().disposeApp(spec.app));
    expect(current()).toHaveLength(0);
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(true);
    await Effect.runPromise(reopen().completeAppDisposal(spec.app));
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(false);
    expect(calls.filter((call) => call.args[1] === "terminate").map((call) => call.args[2])).toEqual([
      id,
      id,
    ]);
  });

  test("disposal rechecks paused health before marking or terminating", async () => {
    const { client, calls, current, setCurrent, stateStore } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    await Effect.runPromise(client.drainApp(spec.app));
    const before = calls.length;
    setCurrent([session({ paused: false })]);
    expect(Exit.isFailure(await Effect.runPromiseExit(client.disposeApp(spec.app)))).toBe(true);
    setCurrent([session({ paused: true, conflicts: [{ path: "README.md" }] })]);
    expect(Exit.isFailure(await Effect.runPromiseExit(client.disposeApp(spec.app)))).toBe(true);
    expect(calls.slice(before).some((call) => call.args[1] === "terminate")).toBe(false);
    expect(current()).toHaveLength(1);
    const ledger = await Effect.runPromise(
      stateStore.open({
        namespace: "sessions",
        key: "mutagen.json",
        schema: Schema.Unknown,
        version: 1,
        codec: "json",
      }),
    );
    const value = (await Effect.runPromise(ledger.get)) as {
      appDrains: Array<{ phase: string }>;
    };
    expect(value.appDrains[0]?.phase).toBe("drained");
  });

  test("disposal refuses undrained and invalidated app sessions", async () => {
    const { client, calls, current } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    const before = calls.length;
    expect(Exit.isFailure(await Effect.runPromiseExit(client.disposeApp(spec.app)))).toBe(true);
    await Effect.runPromise(client.invalidateAppDrain(spec.app));
    expect(Exit.isFailure(await Effect.runPromiseExit(client.disposeApp(spec.app)))).toBe(true);
    expect(calls.slice(before).some((call) => call.args[1] === "terminate")).toBe(false);
    expect(current()).toHaveLength(1);
  });

  test("invalidation refuses an app already disposing", async () => {
    const { client, stateStore, calls } = fake({ failTerminateOnce: true });
    await Effect.runPromise(client.create({ name, spec }));
    await Effect.runPromise(client.drainApp(spec.app));
    expect(Exit.isFailure(await Effect.runPromiseExit(client.disposeApp(spec.app)))).toBe(true);
    const before = calls.length;
    expect(Exit.isFailure(await Effect.runPromiseExit(client.invalidateAppDrain(spec.app)))).toBe(true);
    expect(calls).toHaveLength(before);
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(true);
  });

  test("invalidation refuses a stale drained identifier set", async () => {
    const { client, stateStore, calls } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    await Effect.runPromise(client.drainApp(spec.app));
    const ledger = await Effect.runPromise(
      stateStore.open({
        namespace: "sessions",
        key: "mutagen.json",
        schema: Schema.Unknown,
        version: 1,
        codec: "json",
      }),
    );
    const value = (await Effect.runPromise(ledger.get)) as {
      sessions: unknown[];
      appDrains: Array<{ app: FileSyncSessionSpec["app"]; phase: string; identifiers: string[] }>;
    };
    await Effect.runPromise(
      ledger.set({
        ...value,
        appDrains: value.appDrains.map((entry) => ({ ...entry, identifiers: ["sync_Stale"] })),
      }),
    );
    const before = calls.length;
    expect(Exit.isFailure(await Effect.runPromiseExit(client.invalidateAppDrain(spec.app)))).toBe(true);
    expect(calls).toHaveLength(before);
  });

  test("empty app drain refuses to mint a drained receipt", async () => {
    const { client, calls } = fake();
    expect(Exit.isFailure(await Effect.runPromiseExit(client.drainApp(spec.app)))).toBe(true);
    expect(calls.some((call) => call.args[1] === "flush")).toBe(false);
  });

  test("disposal recovers an exact ID terminated before command acknowledgment", async () => {
    const { client, reopen, stateStore, calls, current } = fake({
      failTerminateAfterDeleteOnce: true,
    });
    await Effect.runPromise(client.create({ name, spec }));
    await Effect.runPromise(client.drainApp(spec.app));
    expect(Exit.isFailure(await Effect.runPromiseExit(client.disposeApp(spec.app)))).toBe(true);
    expect(current()).toHaveLength(0);
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(true);
    await Effect.runPromise(reopen().disposeApp(spec.app));
    expect(calls.filter((call) => call.args[1] === "terminate")).toHaveLength(1);
    await Effect.runPromise(reopen().completeAppDisposal(spec.app));
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(false);
  });

  test("drain refuses a changed exact ID before any resume, flush, or pause", async () => {
    const { client, calls, setCurrent } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    setCurrent([session({ identifier: "sync_Foreign" })]);
    const before = calls.length;
    expect(Exit.isFailure(await Effect.runPromiseExit(client.drainApp(spec.app)))).toBe(true);
    expect(calls.slice(before).every((call) => call.args[1] === "list")).toBe(true);
  });

  test("completion refuses live IDs and tombstones stay durable after disposal", async () => {
    const { client, reopen, stateStore, setCurrent } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    expect(Exit.isFailure(await Effect.runPromiseExit(client.completeAppDisposal(spec.app)))).toBe(true);
    await Effect.runPromise(client.drainApp(spec.app));
    await Effect.runPromise(client.disposeApp(spec.app));
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(true);
    setCurrent([session()]);
    expect(Exit.isFailure(await Effect.runPromiseExit(reopen().completeAppDisposal(spec.app)))).toBe(true);
    expect(await Effect.runPromise(hasDurableMutagenOwnership(stateStore, spec.app))).toBe(true);
  });

  test("one app disposal tombstone does not block another app's session inventory or creation", async () => {
    const { client, setCurrent } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    await Effect.runPromise(client.drainApp(spec.app));
    await Effect.runPromise(client.disposeApp(spec.app));
    expect(await Effect.runPromise(client.list)).toEqual([]);
    const otherSpec: FileSyncSessionSpec = {
      ...spec,
      app: { ...spec.app, id: AppId.make("api"), root: AbsolutePath.make("C:\\Users\\me\\API Project") },
      service: ServiceName.make("api"),
      source: AbsolutePath.make("C:\\Users\\me\\API Project"),
      target: { _tag: "volume", name: "lando-sync-api", path: PortablePath.make("/app") },
    };
    await Effect.runPromise(client.create({ name: "cms-api-app-root", spec: otherSpec }));
    expect((await Effect.runPromise(client.list)).map((entry) => entry.name)).toEqual(["cms-api-app-root"]);
    await Effect.runPromise(client.drainApp(otherSpec.app));
    await Effect.runPromise(client.disposeApp(otherSpec.app));
    expect(await Effect.runPromise(client.list)).toEqual([]);
    await Effect.runPromise(client.completeAppDisposal(spec.app));
    await Effect.runPromise(client.completeAppDisposal(otherSpec.app));
    expect(await Effect.runPromise(client.list)).toEqual([]);
    setCurrent([session()]);
    expect(Exit.isFailure(await Effect.runPromiseExit(client.list))).toBe(true);
  });

  test("a slow app flush leaves the ledger available to another app while same-app mutation waits", async () => {
    let releaseFlush: () => void = () => undefined;
    let enteredFlush: () => void = () => undefined;
    const release = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enteredFlush = resolve;
    });
    const { client, calls } = fake({
      flushGate: { identifier: id, entered: enteredFlush, release },
    });
    const otherSpec: FileSyncSessionSpec = {
      ...spec,
      app: { ...spec.app, id: AppId.make("api"), root: AbsolutePath.make("C:\\Users\\me\\API Project") },
      service: ServiceName.make("api"),
      source: AbsolutePath.make("C:\\Users\\me\\API Project"),
      target: { _tag: "volume", name: "lando-sync-api", path: PortablePath.make("/app") },
    };
    const first = Effect.runPromise(client.create({ name, spec }));
    await entered;
    const sameAppPause = Effect.runPromise(client.pause(name));
    try {
      await Promise.race([
        Effect.runPromise(client.create({ name: "cms-api-app-root", spec: otherSpec })),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Other app waited on slow flush.")), 1_000),
        ),
      ]);
      expect(calls.some((call) => call.args[1] === "pause")).toBe(false);
    } finally {
      releaseFlush();
    }
    await first;
    await sameAppPause;
    expect(calls.some((call) => call.args[1] === "pause")).toBe(true);
  });

  test("a failed drain can be invalidated after conflict repair and reused without losing history", async () => {
    const { client, setCurrent, calls } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    setCurrent([session({ conflicts: [{ root: "conflict.txt" }] })]);
    expect(Exit.isFailure(await Effect.runPromiseExit(client.drainApp(spec.app)))).toBe(true);
    setCurrent([session()]);
    await Effect.runPromise(client.invalidateAppDrain(spec.app));
    await Effect.runPromise(client.create({ name, spec }));
    expect(calls.filter((call) => call.args[1] === "create")).toHaveLength(1);
    await Effect.runPromise(client.drainApp(spec.app));
  });

  test("neutralizes a daemon error before returning session detail", async () => {
    const { client, setCurrent } = fake();
    await Effect.runPromise(client.create({ name, spec }));
    setCurrent([session({ lastError: "password=my-secret-token" })]);
    const listed = await Effect.runPromise(client.list);
    expect(listed[0]?.status).toBe("errored");
    expect(listed[0]?.detail).toContain("Mutagen reported");
    expect(listed[0]?.detail).not.toContain("my-secret-token");
  });
});

describe("prepared Windows Mutagen transport", () => {
  const alias = "C:\\Lando\\runtime\\docker-compat\\docker.exe";
  const makeOptions = (
    prepareDockerCli: () => Effect.Effect<string, unknown>,
    calls: Array<Readonly<Record<string, string>>>,
  ) => ({
    binDir: "C:\\Lando\\bin",
    dataDir: "C:\\Lando\\mutagen-data",
    stateStore: makePluginStateStore(
      makeTestStateStore().service,
      AbsolutePath.make("/tmp/mutagen-windows-transport-test"),
      privateFileAccess,
    ),
    verifyInstalled: async () => true,
    prepareDockerCli,
    hostPlatform: "win32",
    resolveTarget: () => Effect.succeed({ containerId: helper, path: "/lando-data" }),
    runner: {
      run: ({ env }: { env?: Readonly<Record<string, string>> }) =>
        Effect.sync(() => {
          calls.push(env ?? {});
          return { exitCode: 0, stdout: "Mutagen version 0.18.1", stderr: "" };
        }),
    },
  });

  test("routes only the Mutagen child through the prepared alias and owned Podman pipe", async () => {
    const calls: Array<Readonly<Record<string, string>>> = [];
    const inheritedPath = process.env.PATH;
    let preparations = 0;
    const client = await Effect.runPromise(
      makePreparedWindowsMutagenProcessClient(
        makeOptions(
          () =>
            Effect.sync(() => {
              preparations += 1;
              return alias;
            }),
          calls,
        ),
      ),
    );
    expect(await Effect.runPromise(client.version)).toBe("0.18.1");
    expect(await Effect.runPromise(client.version)).toBe("0.18.1");
    expect(preparations).toBe(3);
    expect(calls).toHaveLength(2);
    for (const env of calls) {
      expect(env.MUTAGEN_DOCKER_PATH).toBe("C:\\Lando\\runtime\\docker-compat");
      expect(env.PATH?.split(";")[0]).toBe("C:\\Lando\\runtime\\docker-compat");
      expect(env.DOCKER_HOST).toBe(WINDOWS_LANDO_DOCKER_HOST);
      expect(env.DOCKER_CONTEXT).toBe("");
      expect(env.MUTAGEN_DATA_DIRECTORY).toBe("C:\\Lando\\mutagen-data");
    }
    expect(process.env.PATH).toBe(inheritedPath);
  });

  test("starts Mutagen outside the directory Lando runs in, because its daemon keeps that directory", async () => {
    const directories: Array<string | undefined> = [];
    const client = await Effect.runPromise(
      makePreparedWindowsMutagenProcessClient({
        ...makeOptions(() => Effect.succeed(alias), []),
        runner: {
          run: ({ cwd }: { cwd?: string }) =>
            Effect.sync(() => {
              directories.push(cwd);
              return { exitCode: 0, stdout: "Mutagen version 0.18.1", stderr: "" };
            }),
        },
      }),
    );
    await Effect.runPromise(client.version);
    expect(directories).toEqual(["C:\\Lando\\bin"]);
  });

  test("fails before spawning when preparation is missing, redirected, or later changes", async () => {
    const calls: Array<Readonly<Record<string, string>>> = [];
    for (const badPath of ["docker.exe", "C:\\Lando\\runtime\\podman.exe"]) {
      expect(
        Exit.isFailure(
          await Effect.runPromiseExit(
            makePreparedWindowsMutagenProcessClient(makeOptions(() => Effect.succeed(badPath), calls)),
          ),
        ),
      ).toBe(true);
    }
    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          makePreparedWindowsMutagenProcessClient(
            makeOptions(() => Effect.fail(new Error("managed runtime missing")), calls),
          ),
        ),
      ),
    ).toBe(true);
    expect(calls).toHaveLength(0);

    expect(
      Exit.isFailure(
        await Effect.runPromiseExit(
          makePreparedWindowsMutagenProcessClient({
            ...makeOptions(() => Effect.succeed(alias), calls),
            hostPlatform: "linux",
          }),
        ),
      ),
    ).toBe(true);
    expect(calls).toHaveLength(0);

    let current = alias;
    const client = await Effect.runPromise(
      makePreparedWindowsMutagenProcessClient(makeOptions(() => Effect.succeed(current), calls)),
    );
    expect(await Effect.runPromise(client.version)).toBe("0.18.1");
    current = "C:\\Other\\docker.exe";
    expect(Exit.isFailure(await Effect.runPromiseExit(client.version))).toBe(true);
    expect(calls).toHaveLength(1);
  });
});
