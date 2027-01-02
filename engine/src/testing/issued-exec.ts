import type { App } from "@lando/sdk/app";
import { ExecutionPolicyError } from "@lando/sdk/errors";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { type AbsolutePath, ServiceName } from "@lando/sdk/schema";
import { Renderer, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeInteractionContractRenderer } from "@lando/sdk/test";
import { Context, Effect, Redacted, Schema, type Scope } from "effect";
import type { makeAppHandle } from "../app/handle.ts";
import type { IssuedApps } from "../app/issuance.ts";
import { appOperations } from "../app/operations.ts";

import { retainExecutionOwner } from "../runtime/execution-owner.ts";
import { makeIssuedProvider } from "./issued-provider.ts";

type Make = (...args: [...Parameters<typeof makeAppHandle>, Scope.Closeable]) => App;
const refuse = () =>
  new ExecutionPolicyError({
    message: "The private App probe requires its original inert receiver.",
    remediation: "Use the fixed app-tier fixture.",
  });

export function makeIssuedProof(
  root: AbsolutePath,
  bindApp: (scope: Scope.Scope, issued: IssuedApps) => Make,
) {
  const { layer, registry, provider, applied, counts, pause, resume, pauseNext } = makeIssuedProvider(root);
  const renderer = makeInteractionContractRenderer();
  let first: { scope: Scope.Scope; records: IssuedApps } | undefined;
  let second: IssuedApps | undefined;
  const bind = (scope: Scope.Scope): Make => {
    const records: IssuedApps = new WeakMap();
    if (first) second = records;
    else first = { scope, records };
    const make = bindApp(scope, records);
    return (target, runtime, ops, lifecycle, handleScope) => {
      const app = make(target, Context.add(runtime, Renderer, renderer.service), ops, lifecycle, handleScope);
      if (Context.getOrUndefined(runtime, RuntimeProviderRegistry) !== registry || ops !== appOperations)
        records.delete(app);
      return Object.freeze(app);
    };
  };
  const check = Effect.gen(function* () {
    if ((yield* RuntimeProviderRegistry) !== registry) return yield* refuse();
  });
  let started = false;
  const prove = Effect.fnUntraced(function* ({
    runtimeScope,
    app,
    other,
    sibling,
  }: {
    runtimeScope: Scope.Scope;
    app: App;
    other: App;
    sibling: App;
  }) {
    yield* check;
    const service = applied.services[ServiceName.make("web")];
    const issuer = first;
    if (
      started ||
      !service ||
      issuer?.scope !== runtimeScope ||
      !second?.has(other) ||
      !issuer.records.has(sibling) ||
      app === sibling
    )
      return yield* refuse();
    started = true;
    const options = Schema.decodeUnknownSync(ExecutionSessionOptions)({
      workspaceRoot: root,
      policy: {
        operations: ["service"],
        sourceRoots: [root],
        mutableEnvironments: [{ kind: "borrowed", appId: applied.id }],
      },
    });
    // Bind the requested handle before accepting any invocation input.
    const open = Effect.fnUntraced(function* (handle: App) {
      const record = issuer.records.get(handle);
      if (!record) return yield* refuse();
      const { target, snapshot } = record;
      if (
        snapshot.plan !== applied ||
        target.plan !== snapshot.plan ||
        target.phase !== snapshot.phase ||
        target.root !== snapshot.root ||
        target.app !== snapshot.app ||
        target.landofile !== snapshot.landofile
      )
        return yield* refuse();
      const issued = {
        handle,
        target: record.target,
        runtime: runtimeScope,
        scope: record.handleScope,
        provider,
        applied,
        service,
        user: "fixture",
      };
      const owner = yield* retainExecutionOwner(
        options,
        (input: { handle: App; reference: string }) =>
          Effect.gen(function* () {
            const span = yield* Effect.currentSpan;
            const result = yield* input.handle.exec({
              service: "web",
              user: "fixture",
              command: ["fixture"],
              env: { INPUT: { _tag: "SecretRef", reference: input.reference } },
            });
            return { span: span.name === "issued.invoke", exit: result.exitCode };
          }),
        [{ value: Redacted.make("fixture-protected-value"), expiresAt: Number.MAX_SAFE_INTEGER }],
        issued,
      );
      const grant = owner.credentials[0];
      if (!grant) return yield* refuse();
      return (candidate: App) =>
        owner
          .invoke({ name: "exec" }, { handle: candidate, reference: grant.reference })
          .pipe(Effect.withSpan("issued.invoke"));
    });
    const foreign = (yield* Effect.flip(open(other)))._tag === "ExecutionPolicyError";
    const original = yield* open(app);
    const substituted = (yield* Effect.flip(original(sibling)))._tag === "ExecutionPolicyError";
    const call = (yield* open(app))(app);
    const result = yield* call;
    if (result.exit !== 7) return yield* refuse();
    const replay = (yield* Effect.flip(call))._tag === "ExecutionPolicyError";
    return {
      ...counts,
      foreign,
      sibling: substituted,
      replay,
      span: result.span,
      masked: renderer.stderr() === "[redacted]",
    };
  });
  return {
    bind,
    layer,
    check,
    prove,
    pause,
    resume,
    pauseNext,
    lateIssuanceRefused: (app: App) => !first?.records.has(app),
  };
}
