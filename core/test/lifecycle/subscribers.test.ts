import { describe, expect, test } from "bun:test";
import { decodeGlobalConfigFile } from "@lando/engine/config/global-config";
import { resolveNotifyConfig as projectNotifyConfig } from "@lando/engine/lifecycle/subscriber-config";
import { makeSubscriberRegistrationClosure } from "@lando/engine/lifecycle/subscriber-index";
import { makeCachedSubscriberHandler } from "@lando/engine/lifecycle/subscriber-loader";
import { makeLandoPluginContext } from "@lando/engine/plugins/context";
import { taggedErrorJson } from "@lando/sdk/command-result";
import {
  ConfigError,
  PluginLoadError,
  PluginManifestError,
  SubscriberLevelMismatchError,
} from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { describeFailure } from "@lando/sdk/renderer";
import { AbsolutePath, GlobalConfig, PluginManifest } from "@lando/sdk/schema";
import { makeStateStore } from "@lando/state-store/service";
import { Cause, Effect, Exit, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { canonicalSubscriberCommandIds } from "../../src/lifecycle/index.ts";
import { makeTestManagedFileStore } from "../../src/testing/managed-file.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";

const resolveNotifyConfig = (config: GlobalConfig, commandIds: ReadonlySet<string>) =>
  Effect.fromResult(decodeGlobalConfigFile(config, "/config.yml", { commandIds })).pipe(
    Effect.flatMap(projectNotifyConfig),
  );

const stubHttpClient = (): HttpClient.HttpClient =>
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
  );

const manifest = (subscribers: ReadonlyArray<Record<string, unknown>>) =>
  Schema.decodeUnknownSync(PluginManifest)({
    name: "@example/subscribers",
    version: "1.0.0",
    api: 4,
    subscribers,
  });

const commandManifest = () =>
  Schema.decodeUnknownSync(PluginManifest)({
    name: "@example/commands",
    version: "1.0.0",
    api: 4,
    contributes: { commands: [{ id: "example:release", summary: "Release example." }] },
  });

const bootstrapManifest = (bootstrap: "app" | "tooling" | undefined, selectors: ReadonlyArray<string>) =>
  Schema.decodeUnknownSync(PluginManifest)({
    name: "@example/bootstrap-subscribers",
    version: "1.0.0",
    api: 4,
    ...(bootstrap === undefined ? {} : { bootstrap }),
    subscribers: selectors.map((event, index) => ({
      id: `bootstrap-${index}`,
      selectors: [{ event }],
      module: `./bootstrap-${index}.ts`,
    })),
  });

describe("subscriber runtime", () => {
  test("builds global notify membership from compiled built-ins and plugin manifests", () => {
    // Given: an enabled global plugin contributing a canonical command.
    const plugin = commandManifest();

    // When: cwd-independent command membership is built.
    const ids = new Set(canonicalSubscriberCommandIds([plugin]));

    // Then: compiled built-ins and plugin-contributed commands are both present.
    expect(ids.has("meta:version")).toBe(true);
    expect(ids.has("example:release")).toBe(true);
  });

  test("excludes Landofile-derived ids from global notify membership", () => {
    // Given: only cwd-independent manifests contribute to global membership.
    const plugin = commandManifest();

    // When: global command membership is built without an app registry.
    const ids = new Set(canonicalSubscriberCommandIds([plugin]));

    // Then: an app-local-shaped id absent from global manifests is not admitted.
    expect(ids.has("app:landofile-command")).toBe(false);
  });

  test("closes exact and terminal selectors over a below-commands canonical id", async () => {
    // Given: exact and terminal selectors for a canonical command available before commands bootstrap.
    const closure = makeSubscriberRegistrationClosure([
      manifest([
        {
          id: "terminal",
          selectors: [{ family: "cli-command-terminal" }],
          module: "./terminal.ts",
        },
        {
          id: "version",
          selectors: [{ event: "cli-meta:version-run" }],
          module: "./version.ts",
        },
      ]),
    ]);

    // When: registration closes against built-in metadata, without an app catalog.
    const index = await Effect.runPromise(closure.close({ builtIns: canonicalSubscriberCommandIds([]) }));

    // Then: the exact built-in selector and the symbolic terminal family both match run/error, never init.
    expect(index.forEvent("cli-meta:version-run").map((subscriber) => subscriber.entry.id)).toEqual([
      "terminal",
      "version",
    ]);
    expect(index.forEvent("cli-meta:version-error").map((subscriber) => subscriber.entry.id)).toEqual([
      "terminal",
    ]);
    expect(index.forEvent("cli-meta:version-init")).toEqual([]);
  });

  test("keeps terminal selectors symbolic until a real run or error event", async () => {
    // Given: a family subscriber parsed before any app command catalog exists.
    const closure = makeSubscriberRegistrationClosure([
      manifest([
        {
          id: "terminal",
          selectors: [{ family: "cli-command-terminal" }],
          module: "./terminal.ts",
        },
      ]),
    ]);

    // When: registration closes without listing app commands.
    const before = closure.current();
    const index = await Effect.runPromise(closure.close({ builtIns: ["meta:version"] }));

    // Then: no partial index was visible, and run/error match seen and unseen command ids.
    expect(before).toBeUndefined();
    expect(index.forEvent("cli-meta:version-run").map((subscriber) => subscriber.entry.id)).toEqual([
      "terminal",
    ]);
    expect(index.forEvent("cli-app:newly-seen-error").map((subscriber) => subscriber.entry.id)).toEqual([
      "terminal",
    ]);
    expect(index.forEvent("cli-app:newly-seen-init")).toEqual([]);
    expect(index.forEvent("cli-APP:newly-seen-run")).toEqual([]);
    expect(closure.current()).toBe(index);
  });

  test("sorts exact and family subscribers stably by priority", async () => {
    // Given: subscribers with equal and different priorities targeting one event.
    const closure = makeSubscriberRegistrationClosure([
      manifest([
        { id: "second", selectors: [{ event: "cli-app:start-run" }], module: "./b.ts", priority: 200 },
        { id: "first", selectors: [{ family: "cli-command-terminal" }], module: "./a.ts", priority: 100 },
        { id: "third", selectors: [{ event: "cli-app:start-run" }], module: "./c.ts", priority: 200 },
      ]),
    ]);

    // When: the index is closed without an app catalog.
    const index = await Effect.runPromise(closure.close());

    // Then: lower priority runs first and equal priorities retain declaration order.
    expect(index.forEvent("cli-app:start-run").map((subscriber) => subscriber.entry.id)).toEqual([
      "first",
      "second",
      "third",
    ]);
  });

  test("deduplicates a subscriber selected by both family and exact selectors", async () => {
    // Given: one subscriber overlaps family and exact selectors around another equal-priority subscriber.
    const closure = makeSubscriberRegistrationClosure([
      manifest([
        {
          id: "overlap",
          selectors: [{ family: "cli-command-terminal" }, { event: "cli-app:start-run" }],
          module: "./overlap.ts",
          priority: 100,
        },
        { id: "next", selectors: [{ event: "cli-app:start-run" }], module: "./next.ts", priority: 100 },
      ]),
    ]);

    // When: registration closes with both selectors unbound to an app catalog.
    const index = await Effect.runPromise(closure.close());

    // Then: each subscriber/event pair occurs once and declaration order remains stable.
    expect(index.forEvent("cli-app:start-run").map((subscriber) => subscriber.entry.id)).toEqual([
      "overlap",
      "next",
    ]);
  });

  test("app bootstrap covers minimal plugins commands provider and app paths", async () => {
    // Given: an app-level plugin selecting both phases of every covered bootstrap path.
    const covered = ["minimal", "plugins", "commands", "provider", "app"].flatMap((level) => [
      `pre-bootstrap-${level}`,
      `post-bootstrap-${level}`,
    ]);
    const closure = makeSubscriberRegistrationClosure([bootstrapManifest("app", covered)]);

    // When: subscriber registration closes.
    const exit = await Effect.runPromiseExit(closure.close());

    // Then: every covered event is indexed atomically.
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      for (const [index, event] of covered.entries()) {
        expect(exit.value.forEvent(event).map((subscriber) => subscriber.entry.id)).toEqual([
          `bootstrap-${index}`,
        ]);
      }
    }
    expect(closure.current()).toEqual(Exit.isSuccess(exit) ? exit.value : undefined);
  });

  test("tooling bootstrap covers minimal plugins commands and tooling paths", async () => {
    // Given: a tooling-level plugin selecting both phases of every covered bootstrap path.
    const covered = ["minimal", "plugins", "commands", "tooling"].flatMap((level) => [
      `pre-bootstrap-${level}`,
      `post-bootstrap-${level}`,
    ]);
    const closure = makeSubscriberRegistrationClosure([bootstrapManifest("tooling", covered)]);

    // When: subscriber registration closes.
    const exit = await Effect.runPromiseExit(closure.close());

    // Then: tooling registration does not require provider or app paths.
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      for (const event of covered) expect(exit.value.forEvent(event)).toHaveLength(1);
      expect(exit.value.forEvent("pre-bootstrap-provider")).toEqual([]);
    }
  });

  for (const event of ["pre-bootstrap-tooling", "post-bootstrap-tooling"] as const) {
    test(`default app bootstrap rejects ${event} with a fully populated mismatch error atomically`, async () => {
      // Given: an omitted declaration defaults to app and selects a tooling bootstrap event.
      const closure = makeSubscriberRegistrationClosure([
        bootstrapManifest(undefined, ["pre-bootstrap-minimal", event]),
      ]);

      // When: subscriber registration closes.
      const exit = await Effect.runPromiseExit(closure.close());

      // Then: the concrete tagged failure is complete and no partial index is published.
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(SubscriberLevelMismatchError);
          expect(failure.value).toMatchObject({
            _tag: "SubscriberLevelMismatchError",
            pluginName: "@example/bootstrap-subscribers",
            subscriberId: "bootstrap-1",
            selectedEvent: event,
            declaredLevel: "app",
            eventLevel: "tooling",
            message: `Subscriber "bootstrap-1" from @example/bootstrap-subscribers cannot select "${event}" at declared bootstrap level "app".`,
            remediation: 'Declare bootstrap: "tooling" or select an event covered by bootstrap level "app".',
          });
        }
      }
      expect(closure.current()).toBeUndefined();
    });
  }

  for (const event of ["pre-bootstrap-provider", "post-bootstrap-app"] as const) {
    test(`tooling bootstrap rejects uncovered ${event} atomically`, async () => {
      // Given: a tooling plugin selecting one covered event before an uncovered branch event.
      const closure = makeSubscriberRegistrationClosure([
        bootstrapManifest("tooling", ["post-bootstrap-commands", event]),
      ]);

      // When: subscriber registration closes.
      const exit = await Effect.runPromiseExit(closure.close());

      // Then: mismatch rejection leaves the registration closure unpublished.
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toMatchObject({
            _tag: "SubscriberLevelMismatchError",
            pluginName: "@example/bootstrap-subscribers",
            subscriberId: "bootstrap-1",
            selectedEvent: event,
            declaredLevel: "tooling",
            eventLevel: event.replace(/^pre-bootstrap-|^post-bootstrap-/, ""),
          });
          expect(failure.value).toHaveProperty("message");
          expect(failure.value).toHaveProperty("remediation");
        }
      }
      expect(closure.current()).toBeUndefined();
    });
  }

  test("cli-command-terminal remains limited to run and error for a tooling plugin", async () => {
    // Given: a tooling-level plugin using only the terminal command family.
    const plugin = Schema.decodeUnknownSync(PluginManifest)({
      name: "@example/tooling-terminal",
      version: "1.0.0",
      api: 4,
      bootstrap: "tooling",
      subscribers: [
        {
          id: "terminal",
          selectors: [{ family: "cli-command-terminal" }],
          module: "./terminal.ts",
        },
      ],
    });
    const closure = makeSubscriberRegistrationClosure([plugin]);

    // When: registration closes without expanding the family.
    const index = await Effect.runPromise(closure.close());

    // Then: the family matches run and error only, including a command id absent at registration.
    expect(index.forEvent("cli-app:start-run").map((subscriber) => subscriber.entry.id)).toEqual([
      "terminal",
    ]);
    expect(index.forEvent("cli-app:newly-seen-error").map((subscriber) => subscriber.entry.id)).toEqual([
      "terminal",
    ]);
    expect(index.forEvent("cli-app:start-init")).toEqual([]);
    expect(index.forEvent("pre-bootstrap-tooling")).toEqual([]);
  });

  test("rejects an unknown app command when an authoritative catalog is provided", async () => {
    // Given: an exact app selector absent from the supplied app catalog.
    const closure = makeSubscriberRegistrationClosure([
      manifest([
        {
          id: "plugin-command",
          selectors: [{ event: "cli-app:plugin-command-run" }],
          module: "./plugin-command.ts",
        },
      ]),
    ]);

    // When: registration closes against an authoritative app catalog that omits the target.
    const exit = await Effect.runPromiseExit(closure.close({ appCommandIds: ["app:start"] }));

    // Then: strict membership validation rejects the selector without publishing an index.
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(PluginManifestError);
        expect(failure.value.message).toContain("cli-app:plugin-command-run");
      }
    }
    expect(closure.current()).toBeUndefined();
  });

  test("rejects an invented non-CLI exact selector", async () => {
    // Given: one valid selector followed by an unknown exact selector.
    const closure = makeSubscriberRegistrationClosure([
      manifest([
        { id: "known", selectors: [{ event: "pre-start" }], module: "./known.ts" },
        { id: "unknown", selectors: [{ event: "invented-event" }], module: "./unknown.ts" },
      ]),
    ]);

    // When: registration attempts to close.
    const exit = await Effect.runPromiseExit(closure.close());

    // Then: the tagged manifest failure identifies the subscriber and no index becomes visible.
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(PluginManifestError);
        expect(failure.value.message).toContain("unknown");
        expect(failure.value.message).toContain("invented-event");
      }
    }
    expect(closure.current()).toBeUndefined();
  });

  test("rejects an unknown notify.commands id at its exact config path", async () => {
    // Given: decoded notify config containing an unknown canonical command id.
    const config = Schema.decodeUnknownSync(GlobalConfig)({ notify: { commands: ["app:start", "bad:id"] } });

    // When: the closed command registry validates the config projection.
    const exit = await Effect.runPromiseExit(resolveNotifyConfig(config, new Set(["app:start"])));

    // Then: the existing ConfigError identifies the offending array entry.
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(ConfigError);
        expect(failure.value.issues?.[0]?.path).toEqual(["notify", "commands", 1]);
        expect(failure.value.issues?.[0]?.message).toContain("Unknown canonical command id");
        expect(failure.value.remediation).toContain("registered command");
        expect(describeFailure(taggedErrorJson(failure.value)).issueLines.join("\n")).toContain(
          "Unknown canonical command id",
        );
      }
    }
  });

  test("rejects an app-local-shaped notify id without consulting an app registry", async () => {
    // Given: a defined cwd-independent registry and an app-local-shaped notify entry.
    const config = Schema.decodeUnknownSync(GlobalConfig)({
      notify: { commands: ["meta:version", "example:release", "app:myscript"] },
    });
    const globalCommandIds = new Set(canonicalSubscriberCommandIds([commandManifest()]));

    // When: subscriber configuration resolves with no app registry input.
    const exit = await Effect.runPromiseExit(resolveNotifyConfig(config, globalCommandIds));

    // Then: the offending index and remediation are reported as ConfigError.
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(ConfigError);
        if (failure.value instanceof ConfigError) {
          expect(failure.value.issues?.[0]?.path).toEqual(["notify", "commands", 2]);
          expect(failure.value.remediation).toContain("registered command");
        }
      }
    }
  });

  test("accepts compiled built-in and plugin-contributed notify ids", async () => {
    // Given: notify entries that both belong to the cwd-independent global registry.
    const config = Schema.decodeUnknownSync(GlobalConfig)({
      notify: { commands: ["meta:version", "example:release"] },
    });
    const globalCommandIds = new Set(canonicalSubscriberCommandIds([commandManifest()]));

    // When: subscriber configuration validates global command membership.
    const exit = await Effect.runPromiseExit(resolveNotifyConfig(config, globalCommandIds));

    // Then: both entries remain eligible.
    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isSuccess(exit)) {
      expect(exit.value.commands).toEqual(["meta:version", "example:release"]);
    }
  });

  test("disabled notification policy bypasses command membership validation", async () => {
    // Given: the master switch is off and the dormant allowlist contains an unknown id.
    const config = Schema.decodeUnknownSync(GlobalConfig)({
      notify: { enabled: false, commands: ["bad:id"] },
    });

    // When: subscriber configuration is projected from the closed registry.
    const exit = await Effect.runPromiseExit(resolveNotifyConfig(config, new Set()));

    // Then: disabled policy configuration cannot block unrelated commands.
    expect(Exit.isSuccess(exit)).toBe(true);
  });

  test("loads a subscriber factory lazily and caches its handler exactly once", async () => {
    // Given: a factory loader that records module and factory evaluation.
    let loads = 0;
    let calls = 0;
    const managedFileService = (await Effect.runPromise(Effect.scoped(makeTestManagedFileStore()))).service;
    const context = makeLandoPluginContext({
      id: "@example/subscriber",
      managedFileService,
      stateStore: makeStateStore({ privateFileAccess: ownerOnlyFileAccess }),
      privateFileAccess: ownerOnlyFileAccess,
      pluginStateRoot: Schema.decodeUnknownSync(AbsolutePath)("/tmp/lando-subscriber-test"),
      httpClient: stubHttpClient(),
      publishRender: () => Effect.void,
    });
    const event = Schema.decodeUnknownSync(MessageInfoEvent)({
      _tag: "message.info",
      body: "message",
      timestamp: "2026-07-18T00:00:00.000Z",
    });
    const load = Effect.sync(() => {
      loads += 1;
      return () => () =>
        Effect.sync(() => {
          calls += 1;
        });
    }).pipe(
      Effect.mapError(
        () =>
          new PluginLoadError({
            pluginName: "@example/subscriber",
            message: "load",
            remediation: "Install or register the plugin, then retry.",
          }),
      ),
    );

    // When: the cached handler is requested and invoked twice.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const getHandler = yield* makeCachedSubscriberHandler(load, context, undefined);
          const first = yield* getHandler;
          const second = yield* getHandler;
          yield* first(event);
          yield* second(event);
        }),
      ),
    );

    // Then: loading/factory creation happened once while the handler served both events.
    expect(loads).toBe(1);
    expect(calls).toBe(2);
  });
});
