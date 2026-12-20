import { expect, test } from "bun:test";
import { ServiceFeatureError, ServiceTypeError } from "@lando/sdk/errors";
import { Effect, Result } from "effect";

import {
  ServiceConfigIssue,
  addEnvRecord,
  commandHealthcheck,
  rootIdentity,
  serviceFeatureApply,
  serviceTypeResolve,
} from "../src/services/_feature-helpers.ts";
import { tcpProbe } from "../src/services/_tcp-probe.ts";
import { recordFeatureContext } from "./support/record-feature-context.ts";

test.each([undefined, "Set port: 5433 instead."])(
  "config issues retain paths across resolve and apply with suggestion %p",
  (suggestion) => {
    // Given
    const cause = new ServiceConfigIssue(
      ["environment", "PGPORT"],
      "PGPORT disagrees with port.",
      suggestion,
    );
    const { ctx } = recordFeatureContext({ serviceType: "postgres", normalizedConfig: {}, config: {} });
    const fail = () => {
      throw cause;
    };
    // When
    const resolved = Effect.runSync(Effect.result(serviceTypeResolve("postgres", "fallback", fail)));
    const applied = Effect.runSync(
      Effect.result(serviceFeatureApply("postgres.feature", "fallback", fail)(ctx)),
    );
    // Then
    expect(resolved._tag).toBe("Failure");
    if (Result.isFailure(resolved)) {
      expect(resolved.failure).toBeInstanceOf(ServiceTypeError);
      expect(resolved.failure.cause).toBe(cause);
      expect(resolved.failure.issues).toEqual([
        {
          path: ["environment", "PGPORT"],
          message: "PGPORT disagrees with port.",
          ...(suggestion ? { suggestion } : {}),
        },
      ]);
    }
    expect(applied._tag).toBe("Failure");
    if (Result.isFailure(applied)) {
      expect(applied.failure).toBeInstanceOf(ServiceFeatureError);
      expect(applied.failure.cause).toBe(cause);
      expect(applied.failure.issues).toEqual([
        {
          path: ["environment", "PGPORT"],
          message: "PGPORT disagrees with port.",
          ...(suggestion === undefined ? {} : { suggestion }),
        },
      ]);
    }
  },
);

test("environment records preserve insertion order and later overwrites when applied successively", () => {
  // Given
  const { ctx, calls } = recordFeatureContext({ serviceType: "example", normalizedConfig: {}, config: {} });
  const environment = new Map<string, string>();
  const context = {
    ...ctx,
    addEnv: (key: string, value: string) => {
      ctx.addEnv(key, value);
      environment.set(key, value);
    },
  };
  addEnvRecord(context, { SECOND: "original", FIRST: "first" });
  // When
  addEnvRecord(context, { SECOND: "override", THIRD: "third" });
  // Then
  expect(calls).toEqual([
    ["addEnv", "SECOND", "original"],
    ["addEnv", "FIRST", "first"],
    ["addEnv", "SECOND", "override"],
    ["addEnv", "THIRD", "third"],
  ]);
  expect([...environment]).toEqual([
    ["SECOND", "override"],
    ["FIRST", "first"],
    ["THIRD", "third"],
  ]);
});

test("command healthchecks retain custom timing when defaults are overridden", () => {
  // Given
  const command = ["probe", "--ready"];
  // When
  const healthcheck = commandHealthcheck(command, 90, {
    intervalSeconds: 15,
    timeoutSeconds: 10,
    retries: 0,
  });
  // Then
  expect(healthcheck).toEqual({
    kind: "command",
    command: ["probe", "--ready"],
    intervalSeconds: 15,
    timeoutSeconds: 10,
    retries: 0,
    startPeriodSeconds: 90,
  });
});

test.each([new Error("original message"), "non-error", undefined])(
  "apply preserves the cause and chooses the message for %p",
  (cause) => {
    // Given
    const { ctx } = recordFeatureContext({ serviceType: "example", normalizedConfig: {}, config: {} });
    const apply = serviceFeatureApply("example.feature", "apply fallback", () => {
      throw cause;
    });
    // When
    const result = Effect.runSync(Effect.result(apply(ctx)));
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(ServiceFeatureError);
      expect(result.failure).toMatchObject({
        _tag: "ServiceFeatureError",
        feature: "example.feature",
        message: cause instanceof Error ? cause.message : "apply fallback",
        cause,
      });
      expect(result.failure.cause).toBe(cause);
    }
  },
);

test.each([new Error("original message"), "non-error", undefined])(
  "resolve preserves the cause and chooses the message for %p",
  (cause) => {
    // Given
    const resolve = serviceTypeResolve("example", "resolve fallback", () => {
      throw cause;
    });
    // When
    const result = Effect.runSync(Effect.result(resolve));
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(ServiceTypeError);
      expect(result.failure).toMatchObject({
        _tag: "ServiceTypeError",
        serviceType: "example",
        message: cause instanceof Error ? cause.message : "resolve fallback",
        cause,
      });
      expect(result.failure.issues).toBeUndefined();
      expect(result.failure.cause).toBe(cause);
    }
  },
);

test("apply defers mutation until execution and passes the original context", () => {
  // Given
  const { ctx, calls } = recordFeatureContext({ serviceType: "example", normalizedConfig: {}, config: {} });
  const effect = serviceFeatureApply("feature", "fallback", (context) => context.setUser("root"))(ctx);
  expect(calls).toEqual([]);
  // When
  const result = Effect.runSync(effect);
  // Then
  expect(result).toBeUndefined();
  expect(calls).toEqual([["setUser", "root"]]);
});

test("resolve preserves the returned object", () => {
  // Given
  const value = { base: "lando" };
  // When
  const result = Effect.runSync(serviceTypeResolve("example", "fallback", () => value));
  // Then
  expect(result).toBe(value);
});

test.each([10, 20, 30])(
  "TCP healthcheck preserves the target and timing at %d seconds",
  (startPeriodSeconds) => {
    // Given
    const expected = {
      kind: "command" as const,
      command: ["sh", "-c", expect.any(String), "lando-probe"],
      target: { port: 8080, transport: "tcp" as const, names: [], primary: false },
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
      startPeriodSeconds,
    };
    // When
    const result = tcpProbe(8080, startPeriodSeconds);
    // Then
    expect(result).toEqual(expected);
  },
);

test("root identity keeps Apache homes in order and allocates fresh objects", () => {
  // Given
  const homes = { "www-data": "/home/www-data" };
  const first = rootIdentity(homes);
  // When
  const second = rootIdentity(homes);
  // Then
  expect(second).toEqual({ defaultUser: "root", homes: { root: "/root", "www-data": "/home/www-data" } });
  expect(Object.keys(second.homes)).toEqual(["root", "www-data"]);
  expect(second).not.toBe(first);
  expect(second.homes).not.toBe(first.homes);
  expect(second.homes).not.toBe(homes);
  expect(rootIdentity()).toEqual({ defaultUser: "root", homes: { root: "/root" } });
});
