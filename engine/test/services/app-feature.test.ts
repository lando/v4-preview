import { describe, expect, test } from "bun:test";
import type { AppFeatureContext, AppFeatureDefinition, ServiceAppMountIntent } from "@lando/sdk/services";
import { Cause, Duration, Effect, Exit, Option, Schema } from "effect";
import {
  type AppFeatureServiceDraft,
  type ComposeAppFeature,
  type ComposeAppFeaturesInput,
  composeAppFeatures,
} from "../../src/services/app-feature.ts";
import { finalizeDraft } from "../../src/services/finalize-service.ts";

const draft = (over: Partial<AppFeatureServiceDraft> & { serviceName: string }): AppFeatureServiceDraft => ({
  serviceName: over.serviceName,
  serviceType: over.serviceType ?? "node",
  base: over.base ?? "lando",
  ...(over.framework === undefined ? {} : { framework: over.framework }),
  featureIds: over.featureIds ?? [],
  normalizedConfig: over.normalizedConfig ?? {},
  ...(over.resolutionMetadata === undefined ? {} : { resolutionMetadata: over.resolutionMetadata }),
  ...(over.connection === undefined ? {} : { connection: over.connection }),
  name: over.serviceName as AppFeatureServiceDraft["name"],
  type: over.serviceType ?? "node",
  provider: (over.provider ?? "test") as AppFeatureServiceDraft["provider"],
  primary: over.primary ?? false,
  ...(over.artifact === undefined ? {} : { artifact: over.artifact }),
  ...(over.command === undefined ? {} : { command: over.command }),
  ...(over.entrypoint === undefined ? {} : { entrypoint: over.entrypoint }),
  environment: over.environment ?? {},
  ...(over.user === undefined ? {} : { user: over.user }),
  ...(over.workingDirectory === undefined ? {} : { workingDirectory: over.workingDirectory }),
  ...(over.appMount === undefined ? {} : { appMount: over.appMount }),
  mounts: over.mounts ?? [],
  buildSteps: over.buildSteps ?? [],
  storage: over.storage ?? [],
  endpoints: over.endpoints ?? [],
  dependsOn: over.dependsOn ?? [],
  ...(over.healthcheck === undefined ? {} : { healthcheck: over.healthcheck }),
  ...(over.certs === undefined ? {} : { certs: over.certs }),
  hostAliases: over.hostAliases ?? [],
});

const feature = (
  definition: AppFeatureDefinition,
  config?: Readonly<Record<string, unknown>>,
): ComposeAppFeature => ({ id: definition.id, definition, ...(config === undefined ? {} : { config }) });

const inputFor = (
  services: ReadonlyArray<AppFeatureServiceDraft>,
  features: ReadonlyArray<ComposeAppFeature>,
  over?: Partial<ComposeAppFeaturesInput>,
): ComposeAppFeaturesInput => ({
  appName: "myapp",
  appRoot: "/srv/apps/myapp",
  services,
  features,
  ...over,
});

const run = (input: ComposeAppFeaturesInput) => Effect.runPromise(composeAppFeatures(input));
const runExit = (input: ComposeAppFeaturesInput) => Effect.runPromiseExit(composeAppFeatures(input));

describe("composeAppFeatures activation gating", () => {
  test.each([true, false])("authored init %s wins over app-feature contribution", async (init) => {
    // Given
    const service = draft({ serviceName: "web", normalizedConfig: { init } });
    const initFeature: AppFeatureDefinition = {
      id: "app.init",
      priority: 100,
      selectors: { names: ["web"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setInit(!init))),
    };
    // When
    await run(inputFor([service], [feature(initFeature)]));
    const plan = finalizeDraft(service);
    // Then
    expect(plan).toHaveProperty("init", init);
  });
  test.each([true, false])("finalizes app-feature init %s", async (init) => {
    // Given
    const service = draft({ serviceName: "web" });
    const initFeature: AppFeatureDefinition = {
      id: "app.init",
      priority: 100,
      selectors: { names: ["web"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setInit(init))),
    };
    // When
    await run(inputFor([service], [feature(initFeature)]));
    const plan = finalizeDraft(service);
    // Then
    expect(plan).toHaveProperty("init", init);
  });

  test("rejects conflicting app-feature init writes", async () => {
    // Given
    const features = [true, false].map(
      (init): AppFeatureDefinition => ({
        id: `app.init.${init}`,
        priority: 100,
        selectors: { names: ["web"] },
        apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setInit(init))),
      }),
    );
    // When
    const result = await runExit(
      inputFor(
        [draft({ serviceName: "web" })],
        features.map((f) => feature(f)),
      ),
    );
    // Then
    expect(Exit.isFailure(result)).toBe(true);
    if (Exit.isFailure(result)) {
      const error = Cause.findErrorOption(result.cause);
      expect(Option.isSome(error)).toBe(true);
      if (Option.isSome(error)) {
        expect(error.value._tag).toBe("MutationConflict");
        if (error.value._tag === "MutationConflict") expect(error.value.field).toBe("init");
      }
    }
  });

  test("an activated feature mutates selected service drafts in place", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php" }), draft({ serviceName: "node" })];
    const smtp: AppFeatureDefinition = {
      id: "mailpit.smtp",
      priority: 100,
      activatedBy: { services: { type: "php" } },
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => service.addEnv("MAIL_HOST", "mailpit.global.internal"));
        }),
    };

    const result = await run(inputFor(services, [feature(smtp)]));

    expect(services[0]?.environment.MAIL_HOST).toBe("mailpit.global.internal");
    expect(services[1]?.environment.MAIL_HOST).toBeUndefined();
    expect(result.activatedFeatures.map((f) => f.id)).toEqual(["mailpit.smtp"]);
    expect(result.activatedFeatures[0]?.selectedServices).toEqual(["php"]);
  });

  test("a no-match feature is a true no-op: no mutation, no activated entry", async () => {
    const services = [draft({ serviceName: "node" })];
    const calls: string[] = [];
    const phpOnly: AppFeatureDefinition = {
      id: "php-only",
      priority: 100,
      activatedBy: { services: { type: "php" } },
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          calls.push("applied");
          ctx.forEachMutable((service) => service.addEnv("X", "1"));
        }),
    };

    const result = await run(inputFor(services, [feature(phpOnly)]));

    expect(calls).toEqual([]);
    expect(services[0]?.environment.X).toBeUndefined();
    expect(result.activatedFeatures).toEqual([]);
  });

  test("omitted activatedBy means active; activatedBy.services AND's type with hasFeature", async () => {
    const services = [
      draft({ serviceName: "php", serviceType: "php", featureIds: ["lando.app-mount"] }),
      draft({ serviceName: "php2", serviceType: "php", featureIds: [] }),
    ];
    const both: AppFeatureDefinition = {
      id: "both",
      priority: 100,
      activatedBy: { services: { type: "php", hasFeature: "lando.app-mount" } },
      selectors: { names: ["php", "php2"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => service.addEnv("BOTH", "1"));
        }),
    };

    const result = await run(inputFor(services, [feature(both)]));

    expect(result.activatedFeatures.map((f) => f.id)).toEqual(["both"]);
    expect(services[0]?.environment.BOTH).toBe("1");
    expect(services[1]?.environment.BOTH).toBe("1");
  });
});

describe("composeAppFeatures selectors", () => {
  test("omitted selectors selects all drafts", async () => {
    const services = [draft({ serviceName: "a" }), draft({ serviceName: "b" })];
    const all: AppFeatureDefinition = {
      id: "all",
      priority: 100,
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("ALL", "1"))),
    };

    const result = await run(inputFor(services, [feature(all)]));

    expect(result.activatedFeatures[0]?.selectedServices).toEqual(["a", "b"]);
    expect(services.every((s) => s.environment.ALL === "1")).toBe(true);
  });

  test("selector clauses union; order preserved; names de-duplicated", async () => {
    const services = [
      draft({ serviceName: "php", serviceType: "php", framework: "drupal" }),
      draft({ serviceName: "worker", serviceType: "node", framework: "drupal" }),
      draft({ serviceName: "cache", serviceType: "redis" }),
    ];
    const f: AppFeatureDefinition = {
      id: "union",
      priority: 100,
      selectors: { types: ["php"], framework: ["drupal"], names: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("U", "1"))),
    };

    const result = await run(inputFor(services, [feature(f)]));

    expect(result.activatedFeatures[0]?.selectedServices).toEqual(["php", "worker"]);
  });

  test("hasFeature selector matches drafts whose feature set contains the id", async () => {
    const services = [
      draft({ serviceName: "php", featureIds: ["lando.app-mount"] }),
      draft({ serviceName: "node", featureIds: [] }),
    ];
    const f: AppFeatureDefinition = {
      id: "by-feature",
      priority: 100,
      selectors: { hasFeature: ["lando.app-mount"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("HF", "1"))),
    };

    const result = await run(inputFor(services, [feature(f)]));

    expect(result.activatedFeatures[0]?.selectedServices).toEqual(["php"]);
  });

  test("activated feature whose selector matches nothing raises SelectorMatchedNothing", async () => {
    const services = [draft({ serviceName: "node" })];
    const f: AppFeatureDefinition = {
      id: "empty",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("E", "1"))),
    };

    const exit = await runExit(inputFor(services, [feature(f)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag).toBe("SelectorMatchedNothing");
    }
  });

  test("fromConfig resolves service names through the expression engine", async () => {
    const services = [
      draft({ serviceName: "php", normalizedConfig: { type: "php" } }),
      draft({
        serviceName: "smtp",
        serviceType: "mailpit",
        normalizedConfig: { type: "mailpit", environment: {} },
      }),
    ];
    const f: AppFeatureDefinition = {
      id: "from-config",
      priority: 100,
      selectors: { fromConfig: "{{ services.smtp.config.targets }}" },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("FC", "1"))),
    };
    const resolveFromConfig: ComposeAppFeaturesInput["resolveFromConfig"] = () => Effect.succeed(["php"]);

    const result = await run(inputFor(services, [feature(f)], { resolveFromConfig }));

    expect(result.activatedFeatures[0]?.selectedServices).toEqual(["php"]);
    expect(services[0]?.environment.FC).toBe("1");
  });

  test("default fromConfig exposes app-level expression scopes", async () => {
    const previousTarget = process.env.LANDO_TEST_SELECTOR_TARGET;
    process.env.LANDO_TEST_SELECTOR_TARGET = "php";
    try {
      const services = [
        draft({ serviceName: "php", normalizedConfig: { type: "php" } }),
        draft({ serviceName: "node", normalizedConfig: { type: "node" } }),
      ];
      const f: AppFeatureDefinition = {
        id: "from-config-context",
        priority: 100,
        selectors: {
          fromConfig:
            '{{ app.name == "myapp" && env.LANDO_TEST_SELECTOR_TARGET == "php" ? vars.targets : [] }}',
        },
        apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("FC_CONTEXT", "1"))),
      };

      const result = await run(inputFor(services, [feature(f, { targets: ["php"] })]));

      expect(result.activatedFeatures[0]?.selectedServices).toEqual(["php"]);
      expect(services[0]?.environment.FC_CONTEXT).toBe("1");
      expect(services[1]?.environment.FC_CONTEXT).toBeUndefined();
    } finally {
      if (previousTarget === undefined) process.env.LANDO_TEST_SELECTOR_TARGET = undefined;
      else process.env.LANDO_TEST_SELECTOR_TARGET = previousTarget;
    }
  });
});

describe("composeAppFeatures idempotency and conflicts", () => {
  test("re-applying the same env value is idempotent", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php" })];
    const f: AppFeatureDefinition = {
      id: "idem",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((s) => {
            s.addEnv("K", "v");
            s.addEnv("K", "v");
          });
        }),
    };

    const exit = await runExit(inputFor(services, [feature(f)]));

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(services[0]?.environment.K).toBe("v");
  });

  test("divergent env writes across features raise MutationConflict", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php" })];
    const a: AppFeatureDefinition = {
      id: "a",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("K", "one"))),
    };
    const b: AppFeatureDefinition = {
      id: "b",
      priority: 200,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("K", "two"))),
    };

    const exit = await runExit(inputFor(services, [feature(a), feature(b)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag).toBe("MutationConflict");
    }
  });

  test("a pre-existing stage-3 env value is not treated as a conflict", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php", environment: { K: "stage3" } })];
    const f: AppFeatureDefinition = {
      id: "overwrite",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("K", "feature"))),
    };

    const exit = await runExit(inputFor(services, [feature(f)]));

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(services[0]?.environment.K).toBe("feature");
  });

  test("divergent setCommand writes across features raise MutationConflict", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php" })];
    const a: AppFeatureDefinition = {
      id: "a",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setCommand(["one"]))),
    };
    const b: AppFeatureDefinition = {
      id: "b",
      priority: 200,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setCommand(["two"]))),
    };

    const exit = await runExit(inputFor(services, [feature(a), feature(b)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error._tag).toBe("MutationConflict");
      if (error._tag === "MutationConflict") {
        expect(error.field).toBe("command");
      }
    }
  });

  test("setCommand with differing projectUser options raises MutationConflict", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php" })];
    const a: AppFeatureDefinition = {
      id: "a",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => ctx.forEachMutable((s) => s.setCommand(["serve"], { projectUser: true }))),
    };
    const b: AppFeatureDefinition = {
      id: "b",
      priority: 200,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setCommand(["serve"]))),
    };

    const exit = await runExit(inputFor(services, [feature(a), feature(b)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error._tag).toBe("MutationConflict");
      if (error._tag === "MutationConflict") {
        expect(error.field).toBe("command");
      }
    }
  });

  test("setCommand treats omitted, undefined, and runtime false projectUser as equal", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php" })];
    const omitted: AppFeatureDefinition = {
      id: "omitted",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setCommand(["serve"]))),
    };
    const explicitUndefined: AppFeatureDefinition = {
      id: "explicit-undefined",
      priority: 200,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setCommand(["serve"], {}))),
    };
    const runtimeFalse: AppFeatureDefinition = {
      id: "runtime-false",
      priority: 300,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() =>
          ctx.forEachMutable((s) => s.setCommand(["serve"], { projectUser: false as unknown as true })),
        ),
    };

    await run(inputFor(services, [feature(omitted), feature(explicitUndefined), feature(runtimeFalse)]));

    expect(services[0]?.command).toEqual(["serve"]);
    expect(services[0]?.launcherProjectUser === true).toBe(false);
  });

  test("divergent setAppMount writes across features raise MutationConflict", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php" })];
    const appMount = (source: string): ServiceAppMountIntent => ({
      source: source as ServiceAppMountIntent["source"],
      target: "/app" as ServiceAppMountIntent["target"],
      readOnly: false,
      excludes: [],
      includes: [],
    });
    const a: AppFeatureDefinition = {
      id: "a",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setAppMount(appMount("/a")))),
    };
    const b: AppFeatureDefinition = {
      id: "b",
      priority: 200,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setAppMount(appMount("/b")))),
    };

    const exit = await runExit(inputFor(services, [feature(a), feature(b)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag).toBe("MutationConflict");
    }
  });

  test("two features setting structurally-equal whole fields stay idempotent", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php" })];
    const a: AppFeatureDefinition = {
      id: "a",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setCommand(["serve"]))),
    };
    const b: AppFeatureDefinition = {
      id: "b",
      priority: 200,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setCommand(["serve"]))),
    };

    const exit = await runExit(inputFor(services, [feature(a), feature(b)]));

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(services[0]?.command).toEqual(["serve"]);
  });

  test("a single feature overwriting a pre-existing stage-3 whole field is not a conflict", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php", command: ["stage3"] })];
    const f: AppFeatureDefinition = {
      id: "overwrite",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.setCommand(["feature"]))),
    };

    const exit = await runExit(inputFor(services, [feature(f)]));

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(services[0]?.command).toEqual(["feature"]);
  });
});

describe("composeAppFeatures cycle detection", () => {
  test("reports the mutation cycle in priority order without repeating its start", async () => {
    // Given
    const services = ["alpha", "beta", "gamma"].map((name) =>
      draft({ serviceName: name, serviceType: name }),
    );
    const features = [
      { id: "feat-c", priority: 300, trigger: "gamma", selected: "alpha" },
      { id: "feat-b", priority: 200, trigger: "beta", selected: "gamma" },
      { id: "feat-a", priority: 100, trigger: "alpha", selected: "beta" },
    ].map(({ id, priority, trigger, selected }) =>
      feature({
        id,
        priority,
        activatedBy: { services: { type: trigger } },
        selectors: { types: [selected] },
        apply: () => Effect.void,
      }),
    );
    // When
    const error = await Effect.runPromise(Effect.flip(composeAppFeatures(inputFor(services, features))));
    // Then
    expect(error).toMatchObject({
      _tag: "CycleDetected",
      cycle: ["feat-a", "feat-b", "feat-c"],
      message: "App features form a mutation cycle: feat-a -> feat-b -> feat-c",
      remediation:
        "Declare or narrow each feature's mutates to the services it actually writes, or break the mutual mutation so no two features write each other's trigger services.",
    });
  });

  test("A<->B mutual mutation is rejected with AppFeatureCycleError", async () => {
    const services = [
      draft({ serviceName: "alpha", serviceType: "alpha" }),
      draft({ serviceName: "beta", serviceType: "beta" }),
    ];
    const a: AppFeatureDefinition = {
      id: "feat-a",
      priority: 100,
      activatedBy: { services: { type: "alpha" } },
      selectors: { types: ["beta"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("A", "1"))),
    };
    const b: AppFeatureDefinition = {
      id: "feat-b",
      priority: 200,
      activatedBy: { services: { type: "beta" } },
      selectors: { types: ["alpha"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("B", "1"))),
    };

    const exit = await runExit(inputFor(services, [feature(a), feature(b)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error._tag).toBe("CycleDetected");
      if (error._tag === "CycleDetected") {
        expect(error.cycle).toContain("feat-a");
        expect(error.cycle).toContain("feat-b");
      }
    }
  });

  test("a feature that mutates its own trigger service is not a cycle", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php" })];
    const f: AppFeatureDefinition = {
      id: "self",
      priority: 100,
      activatedBy: { services: { type: "php" } },
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("S", "1"))),
    };

    const exit = await runExit(inputFor(services, [feature(f)]));

    expect(Exit.isSuccess(exit)).toBe(true);
  });

  test("two broad-read, narrow-mutate features do not form a cycle", async () => {
    // Given: each feature selects (reads) every service but declares writes
    // only to its own trigger type, the adminer/nginx shape from #3982.
    const services = [
      draft({ serviceName: "alpha", serviceType: "alpha" }),
      draft({ serviceName: "beta", serviceType: "beta" }),
    ];
    const wire = (id: string, priority: number, own: string): AppFeatureDefinition => ({
      id,
      priority,
      activatedBy: { services: { type: own } },
      mutates: { types: [own] },
      apply: (ctx) =>
        Effect.sync(() => {
          // Reads every selected view; writes only its own type.
          expect(ctx.selected.map((view) => view.serviceName)).toEqual(["alpha", "beta"]);
          ctx.forEachMutable((service) => {
            if (service.service.serviceType === own) service.addEnv("WIRED", id);
          });
        }),
    });

    const result = await run(
      inputFor(services, [feature(wire("feat-a", 100, "alpha")), feature(wire("feat-b", 200, "beta"))]),
    );

    expect(services[0]?.environment.WIRED).toBe("feat-a");
    expect(services[1]?.environment.WIRED).toBe("feat-b");
    expect(result.activatedFeatures.map((f) => f.id)).toEqual(["feat-a", "feat-b"]);
    expect(result.activatedFeatures.map((f) => f.selectedServices)).toEqual([
      ["alpha", "beta"],
      ["alpha", "beta"],
    ]);
  });

  test("declared mutual mutation still cycles even when selection is broader", async () => {
    const services = [
      draft({ serviceName: "alpha", serviceType: "alpha" }),
      draft({ serviceName: "beta", serviceType: "beta" }),
    ];
    const a: AppFeatureDefinition = {
      id: "feat-a",
      priority: 100,
      activatedBy: { services: { type: "alpha" } },
      mutates: { types: ["beta"] },
      apply: () => Effect.void,
    };
    const b: AppFeatureDefinition = {
      id: "feat-b",
      priority: 200,
      activatedBy: { services: { type: "beta" } },
      mutates: { types: ["alpha"] },
      apply: () => Effect.void,
    };

    const exit = await runExit(inputFor(services, [feature(a), feature(b)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag).toBe("CycleDetected");
    }
  });
});

describe("composeAppFeatures mutates declaration", () => {
  test("a write outside the declared mutates set fails with UndeclaredMutation", async () => {
    const services = [
      draft({ serviceName: "alpha", serviceType: "alpha" }),
      draft({ serviceName: "beta", serviceType: "beta" }),
    ];
    const f: AppFeatureDefinition = {
      id: "feat-a",
      priority: 100,
      activatedBy: { services: { type: "alpha" } },
      mutates: { types: ["alpha"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.select("beta")?.addEnv("NOPE", "1");
        }),
    };

    const exit = await runExit(inputFor(services, [feature(f)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toMatchObject({
        _tag: "UndeclaredMutation",
        feature: "feat-a",
        service: "beta",
      });
      expect(error.remediation).toContain("mutates");
    }
    expect(services[1]?.environment.NOPE).toBeUndefined();
  });

  test("reading a selected-but-unwritable service view is allowed", async () => {
    const services = [
      draft({ serviceName: "alpha", serviceType: "alpha" }),
      draft({ serviceName: "beta", serviceType: "beta" }),
    ];
    const seen: string[] = [];
    const f: AppFeatureDefinition = {
      id: "feat-a",
      priority: 100,
      activatedBy: { services: { type: "alpha" } },
      mutates: { types: ["alpha"] },
      apply: (ctx) =>
        Effect.sync(() => {
          const beta = ctx.select("beta")?.service;
          if (beta !== undefined) seen.push(beta.serviceType);
          ctx.forEachMutable((service) => {
            seen.push(service.service.serviceType);
            service.addEnv("OK", "1");
          });
        }),
    };

    const exit = await runExit(inputFor(services, [feature(f)]));

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(seen).toEqual(["beta", "alpha"]);
    expect(services[0]?.environment.OK).toBe("1");
  });

  test("mutates matching an unselected service is a typed selector error", async () => {
    const services = [
      draft({ serviceName: "alpha", serviceType: "alpha" }),
      draft({ serviceName: "beta", serviceType: "beta" }),
    ];
    const f: AppFeatureDefinition = {
      id: "feat-a",
      priority: 100,
      activatedBy: { services: { type: "alpha" } },
      selectors: { types: ["alpha"] },
      mutates: { types: ["alpha", "beta"] },
      apply: () => Effect.void,
    };

    const exit = await runExit(inputFor(services, [feature(f)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error._tag).toBe("SelectorMatchedNothing");
      expect(error.message).toContain("beta");
      expect(error.remediation).toContain("mutates");
    }
  });

  test("mutates matching nothing is a read-only pass, not an error", async () => {
    const services = [draft({ serviceName: "alpha", serviceType: "alpha" })];
    const seen: string[] = [];
    const f: AppFeatureDefinition = {
      id: "reader",
      priority: 100,
      activatedBy: { services: { type: "alpha" } },
      mutates: { types: ["beta"] },
      apply: (ctx) =>
        Effect.sync(() => {
          seen.push(...ctx.selected.map((view) => view.serviceName));
        }),
    };

    const result = await run(inputFor(services, [feature(f)]));

    expect(seen).toEqual(["alpha"]);
    expect(result.activatedFeatures[0]?.selectedServices).toEqual(["alpha"]);
    expect(services[0]?.environment).toEqual({});
  });

  test("omitted mutates keeps the whole selection writable", async () => {
    const services = [
      draft({ serviceName: "alpha", serviceType: "alpha" }),
      draft({ serviceName: "beta", serviceType: "beta" }),
    ];
    const f: AppFeatureDefinition = {
      id: "all",
      priority: 100,
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("ALL", "1"))),
    };

    const result = await run(inputFor(services, [feature(f)]));

    expect(result.activatedFeatures[0]?.selectedServices).toEqual(["alpha", "beta"]);
    expect(services.every((s) => s.environment.ALL === "1")).toBe(true);
  });

  test("a clone parent must be selected but need not be in mutates", async () => {
    const services = [
      draft({ serviceName: "alpha", serviceType: "alpha" }),
      draft({ serviceName: "beta", serviceType: "beta" }),
    ];
    const f: AppFeatureDefinition = {
      id: "cloner",
      priority: 100,
      activatedBy: { services: { type: "alpha" } },
      mutates: { types: ["alpha"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.addClonedService({ from: "beta", name: "beta-sidecar", command: ["run"] });
        }),
    };

    const result = await run(inputFor(services, [feature(f)]));

    expect(result.clones).toMatchObject([{ feature: "cloner", from: "beta", name: "beta-sidecar" }]);
  });

  test("cloning an unselected but existing service fails with a typed clone error", async () => {
    const services = [
      draft({ serviceName: "alpha", serviceType: "alpha" }),
      draft({ serviceName: "beta", serviceType: "beta" }),
    ];
    const f: AppFeatureDefinition = {
      id: "cloner",
      priority: 100,
      activatedBy: { services: { type: "alpha" } },
      selectors: { types: ["alpha"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.addClonedService({ from: "beta", name: "beta-sidecar", command: ["run"] });
        }),
    };

    const exit = await runExit(inputFor(services, [feature(f)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toMatchObject({
        _tag: "CloneError",
        feature: "cloner",
        service: "beta-sidecar",
        from: "beta",
        reason: "unselected-parent",
      });
      expect(error.remediation).toContain("selectors");
    }
  });

  test("a swallowed undeclared-mutation refusal still fails planning", async () => {
    const services = [
      draft({ serviceName: "alpha", serviceType: "alpha" }),
      draft({ serviceName: "beta", serviceType: "beta" }),
    ];
    const f: AppFeatureDefinition = {
      id: "feat-a",
      priority: 100,
      activatedBy: { services: { type: "alpha" } },
      mutates: { types: ["alpha"] },
      apply: (ctx) =>
        Effect.sync(() => {
          try {
            ctx.select("beta")?.addEnv("NOPE", "1");
          } catch {
            // Swallowed: planning must still refuse.
          }
          ctx.select("alpha")?.addEnv("PARTIAL", "1");
        }),
    };

    const exit = await runExit(inputFor(services, [feature(f)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toMatchObject({ _tag: "UndeclaredMutation", feature: "feat-a", service: "beta" });
    }
    expect(services[1]?.environment.NOPE).toBeUndefined();
  });

  test("a swallowed mutation-conflict refusal still fails planning", async () => {
    const services = [draft({ serviceName: "alpha", serviceType: "alpha" })];
    const f: AppFeatureDefinition = {
      id: "feat-a",
      priority: 100,
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => {
            service.setCommand(["one"]);
            try {
              service.setCommand(["two"]);
            } catch {
              // Swallowed: planning must still refuse.
            }
          });
        }),
    };

    const exit = await runExit(inputFor(services, [feature(f)]));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toMatchObject({ _tag: "MutationConflict", feature: "feat-a", service: "alpha" });
    }
  });
});

describe("composeAppFeatures requires aggregation", () => {
  test("aggregates requires.globalServices and providerCapabilities across activated features (dedup, deterministic)", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php" })];
    const mailpit: AppFeatureDefinition = {
      id: "mailpit",
      priority: 100,
      selectors: { types: ["php"] },
      requires: { globalServices: ["mailpit"], providerCapabilities: ["sharedCrossAppNetwork"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("MAIL", "1"))),
    };
    const tracing: AppFeatureDefinition = {
      id: "tracing",
      priority: 200,
      selectors: { types: ["php"] },
      requires: { globalServices: ["mailpit", "otel"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("OTEL", "1"))),
    };

    const result = await run(inputFor(services, [feature(mailpit), feature(tracing)]));

    expect(result.requires.globalServices).toEqual(["mailpit", "otel"]);
    expect(result.requires.providerCapabilities).toEqual(["sharedCrossAppNetwork"]);
  });

  test("an inactive feature does not contribute to requires", async () => {
    const services = [draft({ serviceName: "node" })];
    const phpOnly: AppFeatureDefinition = {
      id: "php-only",
      priority: 100,
      activatedBy: { services: { type: "php" } },
      selectors: { types: ["php"] },
      requires: { globalServices: ["mailpit"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((s) => s.addEnv("X", "1"))),
    };

    const result = await run(inputFor(services, [feature(phpOnly)]));

    expect(result.requires.globalServices).toEqual([]);
  });
});

describe("composeAppFeatures ordering and schema decode", () => {
  test("activated features run in ascending priority, then stable registration index", async () => {
    const services = [draft({ serviceName: "php", serviceType: "php" })];
    const order: string[] = [];
    const mk = (id: string, priority: number): AppFeatureDefinition => ({
      id,
      priority,
      selectors: { types: ["php"] },
      apply: (ctx: AppFeatureContext) =>
        Effect.sync(() => {
          order.push(id);
          ctx.forEachMutable((s) => s.addEnv(id, "1"));
        }),
    });

    await run(inputFor(services, [feature(mk("late", 200)), feature(mk("early", 100))]));

    expect(order).toEqual(["early", "late"]);
  });
});

describe("composeAppFeatures read-only views (#4025)", () => {
  test("stray writes through selected, select, forEachMutable, and config throw and leave drafts untouched", async () => {
    const sharedStorage = { store: "composer-cache", target: "/cache", readOnly: false };
    const callerConfig = { nested: { port: 8080 } };
    const web = draft({
      serviceName: "web",
      serviceType: "php",
      featureIds: ["lando.system"],
      normalizedConfig: { type: "php", storage: [sharedStorage as never] },
      resolutionMetadata: { "example/policy": { family: "debian" } },
      connection: {
        family: "postgres",
        port: 5432,
        creds: { user: "app", password: "secret", database: "app" },
      },
    });
    const db = draft({ serviceName: "db", serviceType: "postgres" });

    for (const mutateView of [
      (ctx: AppFeatureContext) => {
        Object.assign(ctx.config, { nested: { port: 9999 } });
      },
      (ctx: AppFeatureContext) => {
        Object.assign((ctx.config as { nested: { port: number } }).nested, { port: 9999 });
      },
      (ctx: AppFeatureContext) => {
        const view = ctx.selected[0];
        if (view === undefined) throw new Error("Missing selected view");
        Object.assign(view.normalizedConfig, { port: 9000 });
      },
      (ctx: AppFeatureContext) => {
        const creds = ctx.select("web")?.service.connection?.creds;
        if (creds === undefined) throw new Error("Missing connection creds");
        Object.assign(creds, { user: "pwned" });
      },
      (ctx: AppFeatureContext) => {
        ctx.forEachMutable((mutators) => {
          (mutators.service.featureIds as string[]).push("injected");
        });
      },
      (ctx: AppFeatureContext) => {
        const metadata = ctx.selected[0]?.resolutionMetadata;
        if (metadata === undefined) throw new Error("Missing resolutionMetadata");
        Object.assign(metadata, { "example/injected": true });
      },
      (ctx: AppFeatureContext) => {
        const storage = ctx.selected[0]?.normalizedConfig.storage?.[0];
        if (storage === undefined || typeof storage !== "object") throw new Error("Missing storage entry");
        Object.assign(storage, { readOnly: true });
      },
    ]) {
      const mutator: AppFeatureDefinition = {
        id: "stray-writer",
        priority: 100,
        selectors: { names: ["web"] },
        apply: (ctx) =>
          Effect.sync(() => {
            mutateView(ctx);
          }),
      };

      const exit = await runExit(inputFor([web, db], [feature(mutator, callerConfig)]));

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const defect = Cause.findDefect(exit.cause);
        expect(defect._tag).toBe("Success");
        if (defect._tag === "Success") expect(defect.success).toBeInstanceOf(TypeError);
      }
      expect(web.normalizedConfig).not.toHaveProperty("port");
      expect(web.connection?.creds.user).toBe("app");
      expect(web.featureIds).toEqual(["lando.system"]);
      expect(web.resolutionMetadata).toEqual({ "example/policy": { family: "debian" } });
      expect(sharedStorage.readOnly).toBe(false);
      expect(Object.isFrozen(sharedStorage)).toBe(false);
      expect(Object.isFrozen(web.normalizedConfig)).toBe(false);
      expect(callerConfig).toEqual({ nested: { port: 8080 } });
      expect(Object.isFrozen(callerConfig)).toBe(false);
    }
  });

  test("reuses one copied, deep-frozen view per service across selected, select, forEachMutable, and features", async () => {
    const web = draft({ serviceName: "web", serviceType: "php" });
    const seenByFirst: unknown[] = [];
    const seenBySecond: unknown[] = [];
    const first: AppFeatureDefinition = {
      id: "first",
      priority: 100,
      selectors: { names: ["web"] },
      apply: (ctx) =>
        Effect.sync(() => {
          seenByFirst.push(ctx.selected[0], ctx.select("web")?.service);
          ctx.forEachMutable((mutators) => seenByFirst.push(mutators.service));
        }),
    };
    const second: AppFeatureDefinition = {
      id: "second",
      priority: 200,
      selectors: { names: ["web"] },
      apply: (ctx) =>
        Effect.sync(() => {
          seenBySecond.push(ctx.selected[0], ctx.select("web")?.service);
        }),
    };

    await run(inputFor([web], [feature(first), feature(second)]));

    expect(seenByFirst[0]).toBe(seenByFirst[1]);
    expect(seenByFirst[0]).toBe(seenByFirst[2]);
    expect(seenByFirst[0]).toBe(seenBySecond[0]);
    expect(seenBySecond[0]).toBe(seenBySecond[1]);
  });

  test("preserves Duration decoded by a feature schema in ctx.config during apply", async () => {
    const web = draft({ serviceName: "web", serviceType: "php" });
    const featureWithDuration: AppFeatureDefinition = {
      id: "duration-feature",
      priority: 100,
      schema: Schema.Struct({
        timeout: Schema.DurationFromMillis,
        nested: Schema.Struct({ retries: Schema.Finite }),
      }),
      selectors: { names: ["web"] },
      apply: (ctx) =>
        Effect.sync(() => {
          const timeout = ctx.config.timeout;
          expect(Duration.isDuration(timeout)).toBe(true);
          expect(Duration.toMillis(timeout as Duration.Duration)).toBe(45_000);
          expect(Object.isFrozen(ctx.config.nested)).toBe(true);
          ctx.select("web")?.addEnv("TIMEOUT_MS", String(Duration.toMillis(timeout as Duration.Duration)));
        }),
    };

    await run(inputFor([web], [feature(featureWithDuration, { timeout: 45_000, nested: { retries: 3 } })]));

    expect(web.environment.TIMEOUT_MS).toBe("45000");
  });
});

describe("composeAppFeatures forEachMutable (#4024)", () => {
  test("iterates only services matching mutates in service order, and omits forEachMutable", async () => {
    const db = draft({ serviceName: "db", serviceType: "postgres" });
    const webA = draft({ serviceName: "web-a", serviceType: "nginx" });
    const cache = draft({ serviceName: "cache", serviceType: "redis" });
    const webB = draft({ serviceName: "web-b", serviceType: "nginx" });
    const visited: string[] = [];
    let hasForEachSelected = true;
    const wire: AppFeatureDefinition = {
      id: "wire.nginx",
      priority: 100,
      activatedBy: { services: { type: "nginx" } },
      mutates: { types: ["nginx"] },
      apply: (ctx) =>
        Effect.sync(() => {
          hasForEachSelected = "forEachSelected" in ctx;
          ctx.forEachMutable((service) => {
            visited.push(service.service.serviceName);
            service.addEnv("WIRED", String(ctx.selected.length));
          });
        }),
    };

    await run(inputFor([db, webA, cache, webB], [feature(wire)]));

    expect(hasForEachSelected).toBe(false);
    expect(visited).toEqual(["web-a", "web-b"]);
    expect(webA.environment.WIRED).toBe("4");
    expect(webB.environment.WIRED).toBe("4");
    expect(db.environment.WIRED).toBeUndefined();
    expect(cache.environment.WIRED).toBeUndefined();
  });

  test("iterates the whole selection in service order when mutates is absent, and none when mutates is empty", async () => {
    const a = draft({ serviceName: "a", serviceType: "php" });
    const b = draft({ serviceName: "b", serviceType: "node" });
    const allVisited: string[] = [];
    const noneVisited: string[] = [];
    const writeAll: AppFeatureDefinition = {
      id: "write-all",
      priority: 100,
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => allVisited.push(service.service.serviceName));
        }),
    };
    const readOnly: AppFeatureDefinition = {
      id: "read-only",
      priority: 200,
      mutates: {},
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => noneVisited.push(service.service.serviceName));
        }),
    };

    await run(inputFor([a, b], [feature(writeAll), feature(readOnly)]));

    expect(allVisited).toEqual(["a", "b"]);
    expect(noneVisited).toEqual([]);
  });
});
