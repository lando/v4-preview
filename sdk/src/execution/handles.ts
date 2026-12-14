import type { Effect, Scope, Stream } from "effect";
import type { App, ExecAppError, ScratchAcquireError } from "../app/index.ts";
import type {
  ExecutionArtifactError,
  ExecutionCapabilityUnavailableError,
  ExecutionPolicyError,
  ExecutionProcessStateError,
  ExecutionSessionClosedError,
  ProcessExecError,
  ProcessTimeoutError,
  ShellExecError,
} from "../errors/index.ts";
import type { UserLandofileError } from "../services/landofile.ts";
import type {
  ExecutionAcquireInput,
  ExecutionArtifactRef,
  ExecutionObservation,
  ExecutionOperationMetadata,
  ExecutionProcessRequest,
  ExecutionProcessResult,
} from "./contracts.ts";

declare const ExecutionSessionBrand: unique symbol;
declare const ExecutionEnvironmentBrand: unique symbol;
declare const ExecutionProcessBrand: unique symbol;

type AdmissionError = ExecutionPolicyError | ExecutionSessionClosedError;
type EnvironmentError = AdmissionError | ExecutionCapabilityUnavailableError;
type ArtifactError = AdmissionError | ExecutionArtifactError;
type ProcessError = EnvironmentError | ExecutionProcessStateError;
type ProcessInfrastructureError = ProcessExecError | ProcessTimeoutError | ShellExecError | ExecAppError;

type GuardedEffect<Operation> = Operation extends (
  ...args: infer Args
) => Effect.Effect<infer A, infer E, infer R>
  ? (...args: Args) => Effect.Effect<A, E | EnvironmentError, R>
  : never;

/**
 * Bound to the exact retained runtime and source/plan/hook snapshot. This brand prevents
 * structural construction in TypeScript; implementations must also check provenance
 * before delegating. Neither the id nor the brand is an authorization token.
 */
export interface ExecutionEnvironment {
  readonly [ExecutionEnvironmentBrand]: never;
  readonly id: string;
  readonly ownership: "borrowed" | "owned";
  readonly start: GuardedEffect<App["start"]>;
  readonly stop: GuardedEffect<App["stop"]>;
  readonly restart: GuardedEffect<App["restart"]>;
  readonly rebuild: GuardedEffect<App["rebuild"]>;
  readonly destroy: GuardedEffect<App["destroy"]>;
  readonly exec: GuardedEffect<App["exec"]>;
  readonly tooling: GuardedEffect<App["tooling"]>;
  readonly logs: (
    ...args: Parameters<App["logs"]>
  ) => Stream.Stream<
    Stream.Success<ReturnType<App["logs"]>>,
    Stream.Error<ReturnType<App["logs"]>> | EnvironmentError,
    Scope.Scope
  >;
}

type HostProcessRequest = Exclude<ExecutionProcessRequest, { readonly kind: "service" }>;
type ServiceProcessRequest = Omit<
  Extract<ExecutionProcessRequest, { readonly kind: "service" }>,
  "environmentId" | "terminal"
> & {
  readonly environment: ExecutionEnvironment;
  readonly environmentId?: never;
};
type ProcessStdin = Stream.Stream<Uint8Array>;

/** Host PTY requests fail before spawn. Service PTY additionally requires explicit input and provider support. */
export type ExecutionStartProcessInput =
  | (HostProcessRequest & { readonly stdin?: ProcessStdin })
  | (ServiceProcessRequest & { readonly terminal?: never; readonly stdin?: ProcessStdin })
  | (ServiceProcessRequest & {
      readonly terminal: ExecutionTerminalSize;
      readonly stdin: ProcessStdin;
    });
export type ExecutionTerminalSize = NonNullable<ExecutionProcessRequest["terminal"]>;

export type ExecutionOutput =
  | { readonly kind: "chunk"; readonly stream: "stdout" | "stderr"; readonly bytes: Uint8Array }
  | { readonly kind: "gap"; readonly stream: "stdout" | "stderr"; readonly droppedBytes: number };

export interface ExecutionProcess {
  readonly [ExecutionProcessBrand]: never;
  readonly operationId: string;
  /** Lossy, single-reader stream with explicit gaps. Closing the reader does not cancel the child. */
  readonly output: Stream.Stream<
    ExecutionOutput,
    ExecutionProcessStateError | ExecutionSessionClosedError,
    Scope.Scope
  >;
  /** Repeated awaits see the same observed exit, failure or interruption; there is no respawn. */
  readonly await: Effect.Effect<
    ExecutionProcessResult,
    ExecutionProcessStateError | ExecutionSessionClosedError | ProcessInfrastructureError
  >;
  /** Request cancellation through the owning runner. The request is idempotent. */
  readonly interrupt: Effect.Effect<void, ExecutionSessionClosedError>;
  /** Resize a provider PTY only. Host processes never accept resize. */
  readonly resize: (size: ExecutionTerminalSize) => Effect.Effect<void, ProcessError | ExecAppError>;
}

export interface ExecutionArtifactInput {
  /** A host path resolved against the chosen workspace, not a container-only path. */
  readonly sourcePath: string;
  readonly environment?: ExecutionEnvironment;
  readonly mediaType?: string;
}

export interface ExecutionObservationSnapshot {
  readonly records: ReadonlyArray<ExecutionObservation>;
  readonly droppedRecords: number;
}

export interface ExecutionSession {
  readonly [ExecutionSessionBrand]: never;
  readonly id: string;
  /** Invocation scope is supplied internally; all other requirements and the caller's result are preserved. */
  readonly run: <A, E, R>(
    metadata: ExecutionOperationMetadata,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | AdmissionError, Exclude<R, Scope.Scope>>;
  /** Borrow a real App from the same retained runtime without replaying discovery or hooks. */
  readonly borrow: (app: App) => Effect.Effect<ExecutionEnvironment, EnvironmentError>;
  readonly acquire: (
    input: ExecutionAcquireInput,
  ) => Effect.Effect<ExecutionEnvironment, EnvironmentError | ScratchAcquireError | UserLandofileError>;
  /** Both the caller's scope and the session own release of a single process. */
  readonly startProcess: (
    request: ExecutionStartProcessInput,
  ) => Effect.Effect<ExecutionProcess, ProcessError | ProcessInfrastructureError, Scope.Scope>;
  readonly collectArtifact: (
    input: ExecutionArtifactInput,
  ) => Effect.Effect<ExecutionArtifactRef, ArtifactError>;
  readonly retainArtifact: (ref: ExecutionArtifactRef) => Effect.Effect<ExecutionArtifactRef, ArtifactError>;
  readonly readArtifact: (ref: ExecutionArtifactRef) => Stream.Stream<Uint8Array, ArtifactError, Scope.Scope>;
  readonly removeArtifact: (ref: ExecutionArtifactRef) => Effect.Effect<void, ArtifactError>;
  readonly observations: Effect.Effect<ExecutionObservationSnapshot, ExecutionSessionClosedError>;
}
