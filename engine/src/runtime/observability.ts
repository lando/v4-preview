/**
 * Embedding-host observability boundary.
 *
 * An embedding host owns its tracer, span parent, loggers, minimum log level,
 * and error reporters. Lando's library default (silent loggers) applies only
 * when the host has not provided a value: a reference counts as host-provided
 * when it is present in the fiber context and is not the value Lando itself
 * installed (recorded in `LandoLogDefaults`), so a nested Lando layer still
 * replaces an enclosing Lando default rather than treating it as a host choice.
 */
import {
  Cause,
  Context,
  Effect,
  ErrorReporter,
  type LogLevel,
  type Logger,
  Pull,
  References,
  Result,
  Scope,
  Stream,
  Tracer,
} from "effect";
import { ExecutionAdmission } from "../execution/admission.ts";
import { retainDiagnosticTokens } from "../services/diagnostic-redaction.ts";
import { preserveHostEventMarker } from "./host-event-marker.ts";
import { CurrentOperationScope } from "./operation-scope.ts";

interface LandoLogDefaults {
  readonly loggers?: ReadonlySet<Logger.Logger<unknown, unknown>> | undefined;
  readonly level?: LogLevel.LogLevel | undefined;
}

const LandoLogDefaults = Context.Reference<LandoLogDefaults>("@lando/engine/LandoLogDefaults", {
  defaultValue: () => ({}),
});

/** Set inside a Lando operation boundary so nested boundaries do not report a defect twice. */
const InsideErrorBoundary = Context.Reference<boolean>("@lando/engine/InsideErrorBoundary", {
  defaultValue: () => false,
});

const hostOwns = <A>(
  context: Context.Context<never>,
  ref: Context.Reference<A>,
  landoValue: A | undefined,
) => {
  const value = Context.getOrUndefined(context, ref);
  return value !== undefined && value !== landoValue;
};

const hasHostLoggers = (context: Context.Context<never>): boolean =>
  hostOwns(context, References.CurrentLoggers, Context.get(context, LandoLogDefaults).loggers);

const hasHostLogLevel = (context: Context.Context<never>): boolean =>
  hostOwns(context, References.MinimumLogLevel, Context.get(context, LandoLogDefaults).level);

/**
 * Applies Lando's built logging defaults under `host`: drops every logging
 * reference the host owns and records the ones Lando keeps.
 */
export const withLandoLogDefaults = <Services>(
  host: Context.Context<never>,
  defaults: Context.Context<Services>,
): Context.Context<Services> => {
  const hostLoggers = hasHostLoggers(host);
  const hostLevel = hasHostLogLevel(host);
  const loggers = hostLoggers ? Context.omit(References.CurrentLoggers)(defaults) : defaults;
  const kept = hostLevel ? Context.omit(References.MinimumLogLevel)(loggers) : loggers;
  return Context.add(kept, LandoLogDefaults, {
    loggers: hostLoggers ? undefined : Context.getOrUndefined(defaults, References.CurrentLoggers),
    level: hostLevel ? undefined : Context.getOrUndefined(defaults, References.MinimumLogLevel),
  });
};

/**
 * Retains runtime services only. Admission, operation caches, and host observability
 * belong to the invocation.
 */
export const runtimeServiceContext = <Services>(
  context: Context.Context<Services>,
): Context.Context<Exclude<Services, Tracer.ParentSpan>> => {
  const services = Context.omit(
    ExecutionAdmission,
    CurrentOperationScope,
    Tracer.Tracer,
    Tracer.ParentSpan,
    References.TracerEnabled,
    ErrorReporter.CurrentErrorReporters,
  )(context);
  const loggers = hasHostLoggers(services) ? Context.omit(References.CurrentLoggers)(services) : services;
  return hasHostLogLevel(services) ? Context.omit(References.MinimumLogLevel)(loggers) : loggers;
};

/** The retained services under `host`'s observability, marked as inside a Lando boundary. */
const boundaryContext = <Services>(host: Context.Context<never>, runtime: Context.Context<Services>) => {
  const retained = preserveHostEventMarker(host, runtimeServiceContext(runtime));
  const admission = Context.get(host, ExecutionAdmission);
  const services = admission === undefined ? retained : Context.add(retained, ExecutionAdmission, admission);
  const loggers = hasHostLoggers(host) ? Context.omit(References.CurrentLoggers)(services) : services;
  const context = hasHostLogLevel(host) ? Context.omit(References.MinimumLogLevel)(loggers) : loggers;
  return Context.add(retainDiagnosticTokens(host, context), InsideErrorBoundary, true);
};

/**
 * Runs `program` with the retained runtime services under the caller's
 * observability: call-time host loggers and level win over the runtime's
 * defaults, spans parent to the caller's span, and the outermost Lando boundary
 * reports defects (never tagged failures) to the caller's error reporters.
 */
export const provideRuntime = <A, E, R, Services>(
  program: Effect.Effect<A, E, R>,
  runtime: Context.Context<Services>,
): Effect.Effect<A, E, Exclude<R, Exclude<Services, Tracer.ParentSpan>>> =>
  Effect.contextWith((host: Context.Context<never>) => {
    const provided = Effect.provide(program, boundaryContext(host, runtime));
    return Context.get(host, InsideErrorBoundary)
      ? provided
      : provided.pipe(Effect.withErrorReporting({ defectsOnly: true }));
  });

/** Reports a pull's defects without the end-of-stream marker its cause carries when cleanup dies at a normal end. */
const reportPullDefects = <A, E, R>(pull: Pull.Pull<A, E, void, R>): Pull.Pull<A, E, void, R> =>
  Effect.onError(pull, (cause) => {
    const failure = Pull.filterDone(cause);
    return Result.isFailure(failure) && Cause.hasDies(failure.failure)
      ? ErrorReporter.report(failure.failure)
      : Effect.void;
  });

/**
 * Reports defects from pulling `stream` and from closing it. The stream gets its own scope because a
 * consumer that stops early closes it without another pull, where no stream operator sees the cause.
 */
const reportStreamDefects = <A, E, R>(stream: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const scope = yield* Effect.acquireRelease(Scope.make(), (scope, exit) =>
        Scope.close(scope, exit).pipe(
          Effect.provideService(InsideErrorBoundary, true),
          Effect.withErrorReporting({ defectsOnly: true }),
        ),
      );
      const pull = yield* Scope.provide(Stream.toPull(stream), scope);
      return Stream.fromPull(Effect.succeed(reportPullDefects(pull)));
    }),
  );

/** `provideRuntime` for a stream: the boundary covers the whole consumption and its cleanup. */
export const provideRuntimeStream = <A, E, R, Services>(
  stream: Stream.Stream<A, E, R>,
  runtime: Context.Context<Services>,
): Stream.Stream<A, E, Exclude<R, Exclude<Services, Tracer.ParentSpan>>> =>
  Stream.unwrap(
    Effect.contextWith((host: Context.Context<never>) => {
      const provided = Stream.provideContext(stream, boundaryContext(host, runtime));
      return Effect.succeed(
        Context.get(host, InsideErrorBoundary) ? provided : reportStreamDefects(provided),
      );
    }),
  );
