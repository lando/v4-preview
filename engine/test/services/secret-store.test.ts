import { describe, expect, test } from "bun:test";
import { SecretNotFoundError, SecretReferenceInvalidError } from "@lando/sdk/errors";
import { HostEnvironment, SecretStore } from "@lando/sdk/services";
import { Cause, Effect, Exit, Result } from "effect";
import { HostExecutionDefaults } from "../../src/services/host-execution-context";
import * as EnvSecretStore from "../../src/services/secret-store";

const run = <A, E>(effect: Effect.Effect<A, E, SecretStore>, env: Record<string, string | undefined>) =>
  Effect.runPromise(effect.pipe(Effect.provide(EnvSecretStore.layerWith({ env }))));

const runExit = <A, E>(effect: Effect.Effect<A, E, SecretStore>, env: Record<string, string | undefined>) =>
  Effect.runPromiseExit(effect.pipe(Effect.provide(EnvSecretStore.layerWith({ env }))));

describe("env-backed EnvSecretStore.layer", () => {
  test("get resolves a prefixed env var to its value", async () => {
    const value = await run(
      Effect.flatMap(SecretStore, (store) => store.get("MY_TOKEN")),
      { LANDO_SECRET_MY_TOKEN: "abc123" },
    );
    expect(value).toBe("abc123");
  });

  test("get of a missing secret fails with SecretNotFoundError carrying the id", async () => {
    const exit = await runExit(
      Effect.flatMap(SecretStore, (store) => store.get("ABSENT")),
      {},
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(SecretNotFoundError);
        expect(failure.value._tag).toBe("SecretNotFoundError");
        if (failure.value._tag === "SecretNotFoundError") {
          expect(failure.value.secret).toBe("ABSENT");
        }
      }
    }
  });

  test.each(["", "..", " TOKEN", "bad/id", "op://Vault/Item/field"])(
    "get rejects reference %j even when a matching env var exists",
    async (reference) => {
      // Given
      const env = { [`LANDO_SECRET_${reference}`]: "must-not-resolve" };
      // When
      const result = await run(
        Effect.flatMap(SecretStore, (store) => Effect.result(store.get(reference))),
        env,
      );
      // Then
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(SecretReferenceInvalidError);
        expect(result.failure._tag).toBe("SecretReferenceInvalidError");
        if (result.failure._tag === "SecretReferenceInvalidError") {
          expect(result.failure.reference).toBe(reference);
        }
      }
    },
  );

  test("has reflects presence of a prefixed env var", async () => {
    const present = await run(
      Effect.flatMap(SecretStore, (store) => store.has("MY_TOKEN")),
      { LANDO_SECRET_MY_TOKEN: "x" },
    );
    const absent = await run(
      Effect.flatMap(SecretStore, (store) => store.has("MY_TOKEN")),
      {},
    );
    expect(present).toBe(true);
    expect(absent).toBe(false);
  });

  test("has is false for invalid and scheme-qualified ids that get rejects", async () => {
    // Given: matching env vars exist for references get refuses.
    const scheme = "op://Vault/Item/field";
    const malformed = "bad/id";
    const env = {
      [`LANDO_SECRET_${scheme}`]: "present",
      [`LANDO_SECRET_${malformed}`]: "present",
      LANDO_SECRET_TOKEN: "present",
    };
    // When
    const hasScheme = await run(
      Effect.flatMap(SecretStore, (store) => store.has(scheme)),
      env,
    );
    const hasMalformed = await run(
      Effect.flatMap(SecretStore, (store) => store.has(malformed)),
      env,
    );
    const hasToken = await run(
      Effect.flatMap(SecretStore, (store) => store.has("TOKEN")),
      env,
    );
    // Then
    expect(hasScheme).toBe(false);
    expect(hasMalformed).toBe(false);
    expect(hasToken).toBe(true);
  });

  test("list returns prefix-stripped ids, sorted, excluding non-prefixed vars", async () => {
    const ids = await run(
      Effect.flatMap(SecretStore, (store) => store.list),
      {
        LANDO_SECRET_FOO: "1",
        LANDO_SECRET_BAR: "2",
        PATH: "/usr/bin",
        HOME: "/home/lando",
      },
    );
    expect(ids).toEqual(["BAR", "FOO"]);
  });

  test("list never returns secret values, only ids", async () => {
    const ids = await run(
      Effect.flatMap(SecretStore, (store) => store.list),
      { LANDO_SECRET_TOKEN: "super-secret-value" },
    );
    expect(ids).toEqual(["TOKEN"]);
    expect(ids.join(",")).not.toContain("super-secret-value");
  });

  test("supports a custom prefix", async () => {
    const value = await Effect.runPromise(
      Effect.flatMap(SecretStore, (store) => store.get("KEY")).pipe(
        Effect.provide(EnvSecretStore.layerWith({ prefix: "MYAPP_", env: { MYAPP_KEY: "v" } })),
      ),
    );
    expect(value).toBe("v");
  });

  test("empty custom prefix falls back to the default prefix", async () => {
    const env = {
      KEY: "unscoped",
      LANDO_SECRET_KEY: "scoped",
      PATH: "/usr/bin",
    };

    const value = await Effect.runPromise(
      Effect.flatMap(SecretStore, (store) => store.get("KEY")).pipe(
        Effect.provide(EnvSecretStore.layerWith({ prefix: "", env })),
      ),
    );
    const ids = await Effect.runPromise(
      Effect.flatMap(SecretStore, (store) => store.list).pipe(
        Effect.provide(EnvSecretStore.layerWith({ prefix: "", env })),
      ),
    );

    expect(value).toBe("scoped");
    expect(ids).toEqual(["KEY"]);
  });

  test("the store identifies itself as the env store", async () => {
    const id = await run(
      Effect.map(SecretStore, (store) => store.id),
      {},
    );
    expect(id).toBe("env");
  });

  test("default layer reads HostExecutionDefaults env instead of process.env and allows layerWith override", async () => {
    const prevToken = process.env.LANDO_SECRET_ONLY_INVOCATION;
    const prevShared = process.env.LANDO_SECRET_SHARED;
    delete process.env.LANDO_SECRET_ONLY_INVOCATION;
    process.env.LANDO_SECRET_SHARED = "from-process";
    try {
      const defaults = {
        cwd: "/app",
        platform: "linux" as const,
        env: { LANDO_SECRET_ONLY_INVOCATION: "from-invocation", LANDO_SECRET_SHARED: "from-host-defaults" },
      };
      const [onlyInvocation, shared, hasOnly, hasMissing, ids, overridden] = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* SecretStore;
          return yield* Effect.all([
            store.get("ONLY_INVOCATION"),
            store.get("SHARED"),
            store.has("ONLY_INVOCATION"),
            store.has("NOT_IN_INVOCATION"),
            store.list,
            Effect.gen(function* () {
              const innerStore = yield* SecretStore;
              return yield* innerStore.get("SHARED");
            }).pipe(Effect.provide(EnvSecretStore.layerWith({ env: { LANDO_SECRET_SHARED: "from-layer" } }))),
          ]);
        }).pipe(Effect.provide(EnvSecretStore.layer), Effect.provideService(HostExecutionDefaults, defaults)),
      );
      expect(onlyInvocation).toBe("from-invocation");
      expect(shared).toBe("from-host-defaults");
      expect(hasOnly).toBe(true);
      expect(hasMissing).toBe(false);
      expect(ids).toEqual(["ONLY_INVOCATION", "SHARED"]);
      expect(overridden).toBe("from-layer");
    } finally {
      if (prevToken === undefined) delete process.env.LANDO_SECRET_ONLY_INVOCATION;
      else process.env.LANDO_SECRET_ONLY_INVOCATION = prevToken;
      if (prevShared === undefined) delete process.env.LANDO_SECRET_SHARED;
      else process.env.LANDO_SECRET_SHARED = prevShared;
    }
  });

  test("default layer resolves HostEnvironment even without HostExecutionDefaults and prefers HostEnvironment", async () => {
    const prev = process.env.LANDO_SECRET_ENV_ONLY;
    process.env.LANDO_SECRET_ENV_ONLY = "from-process";
    try {
      const fromHostEnvOnly = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* SecretStore;
          return yield* Effect.all([store.get("ENV_ONLY"), store.has("ENV_ONLY"), store.list]);
        }).pipe(
          Effect.provide(EnvSecretStore.layer),
          Effect.provideService(HostEnvironment, { LANDO_SECRET_ENV_ONLY: "from-host-environment" }),
        ),
      );
      expect(fromHostEnvOnly).toEqual(["from-host-environment", true, ["ENV_ONLY"]]);

      const precedence = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* SecretStore;
          return yield* store.get("ENV_ONLY");
        }).pipe(
          Effect.provide(EnvSecretStore.layer),
          Effect.provideService(HostExecutionDefaults, {
            cwd: "/app",
            platform: "linux",
            env: { LANDO_SECRET_ENV_ONLY: "from-host-defaults" },
          }),
          Effect.provideService(HostEnvironment, { LANDO_SECRET_ENV_ONLY: "from-host-environment" }),
        ),
      );
      expect(precedence).toBe("from-host-environment");
    } finally {
      if (prev === undefined) delete process.env.LANDO_SECRET_ENV_ONLY;
      else process.env.LANDO_SECRET_ENV_ONLY = prev;
    }
  });
});
