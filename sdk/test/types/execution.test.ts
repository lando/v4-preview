import { expectTypeOf, test } from "bun:test";
import type { App, ExecAppError, ScratchAcquireError } from "@lando/sdk/app";
import type {
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  ProcessTimeoutError,
} from "@lando/sdk/errors";
import type {
  ExecutionAcquireInput,
  ExecutionEnvironment,
  ExecutionProcess,
  ExecutionProcessRequest,
  ExecutionSession,
  ExecutionSessionService,
  ExecutionStartProcessInput,
} from "@lando/sdk/execution";
import type { LandofileAuthoringShapeWire } from "@lando/sdk/schema";
import type { EventFor, UserLandofileError } from "@lando/sdk/services";
import type { Context, Effect, Scope, Stream } from "effect";

declare class CallerDependency {
  private readonly caller: never;
}
declare const session: ExecutionSession;
declare const effect: Effect.Effect<
  { readonly custom: "value" },
  { readonly _tag: "CallerFailure" },
  CallerDependency | Scope.Scope
>;

// Declarations and assertions in this function are typechecked but never executed.
function checkRun(): void {
  const invocation = session.run({ name: "caller operation" }, effect);
  expectTypeOf<Effect.Success<typeof invocation>>().toEqualTypeOf<{ readonly custom: "value" }>();
  expectTypeOf<Effect.Error<typeof invocation>>().toEqualTypeOf<
    { readonly _tag: "CallerFailure" } | ExecutionPolicyError | ExecutionSessionClosedError
  >();
  expectTypeOf<Effect.Services<typeof invocation>>().toEqualTypeOf<CallerDependency>();
}

test("typed boundary preserves effects, requires scopes, and makes live handles opaque", () => {
  type Open = ReturnType<Context.Service.Shape<typeof ExecutionSessionService>["open"]>;
  expectTypeOf<Effect.Success<Open>>().toEqualTypeOf<ExecutionSession>();
  expectTypeOf<Effect.Services<Open>>().toEqualTypeOf<Scope.Scope>();
  expectTypeOf<Effect.Services<ReturnType<ExecutionSession["startProcess"]>>>().toEqualTypeOf<Scope.Scope>();
  type Borrowed = Parameters<ExecutionSession["borrow"]>[0];
  expectTypeOf<Borrowed>().toEqualTypeOf<App>();
  expectTypeOf<Pick<App, Extract<keyof App, string>>>().not.toExtend<Borrowed>();
  type Acquired = Effect.Error<ReturnType<ExecutionSession["acquire"]>>;
  expectTypeOf<ScratchAcquireError | UserLandofileError>().toExtend<Acquired>();
  expectTypeOf<ProcessTimeoutError | ExecAppError>().toExtend<Effect.Error<ExecutionProcess["await"]>>();
  expectTypeOf<Stream.Success<ReturnType<ExecutionSession["readArtifact"]>>>().toEqualTypeOf<Uint8Array>();
  expectTypeOf<Stream.Services<ReturnType<ExecutionSession["readArtifact"]>>>().toEqualTypeOf<Scope.Scope>();
  expectTypeOf<EventFor<"execution-session-closed">["cleanup"]>().toEqualTypeOf<"complete" | "incomplete">();
  expectTypeOf<ExecutionAcquireInput["detached"]>().toEqualTypeOf<false>();
  expectTypeOf<
    Extract<ExecutionAcquireInput["source"], { readonly kind: "config" }>["config"]
  >().toEqualTypeOf<typeof LandofileAuthoringShapeWire.Encoded>();
  expectTypeOf<
    Pick<ExecutionSession, Extract<keyof ExecutionSession, string>>
  >().not.toExtend<ExecutionSession>();
  expectTypeOf<
    Pick<ExecutionEnvironment, Extract<keyof ExecutionEnvironment, string>>
  >().not.toExtend<ExecutionEnvironment>();
  expectTypeOf<
    Pick<ExecutionProcess, Extract<keyof ExecutionProcess, string>>
  >().not.toExtend<ExecutionProcess>();
  expectTypeOf<
    Extract<ExecutionProcessRequest, { readonly kind: "service" }>
  >().not.toExtend<ExecutionStartProcessInput>();
  type ServiceWire = Extract<ExecutionProcessRequest, { readonly kind: "service" }>;
  expectTypeOf<
    ServiceWire & { readonly environment: ExecutionEnvironment }
  >().not.toExtend<ExecutionStartProcessInput>();
  expectTypeOf<
    Extract<ExecutionStartProcessInput, { readonly kind: "service"; readonly terminal: unknown }>["stdin"]
  >().toEqualTypeOf<Stream.Stream<Uint8Array>>();
  expectTypeOf(checkRun).toBeFunction();
});
