import { Context, type Effect, type Scope } from "effect";
import type {
  EnvironmentValueResolutionError,
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  SecretStoreError,
} from "../errors/index.ts";
import type { AppPlanBase, ServicePlan } from "../schema/app-plan.ts";
import type { Environment } from "../schema/environment-value.ts";
import type { ResolvedBuildSecret, ResolvedSecretFile } from "./provider.ts";

/** The enclosing operation Scope releases the memo; masking remains owned by the runtime through output drain. */
export interface EnvironmentValueResolverSession {
  readonly resolveEnvironment: (
    environment: Environment,
  ) => Effect.Effect<
    Record<string, string>,
    SecretStoreError | EnvironmentValueResolutionError | ExecutionPolicyError | ExecutionSessionClosedError
  >;
  /**
   * Reads the service's planned secret files from their sources, at most 64 KiB each, and registers
   * their text for redaction. A host file is read only at the physical path project approval reviewed.
   * A session asks a secret store once per reference and reads a host file or variable on each call,
   * because an event step can write the file between two calls.
   */
  readonly resolveSecretFiles: (
    plan: Pick<AppPlanBase, "root" | "metadata">,
    service: Pick<ServicePlan, "name" | "secretFiles">,
  ) => Effect.Effect<
    ReadonlyArray<ResolvedSecretFile>,
    SecretStoreError | EnvironmentValueResolutionError | ExecutionPolicyError | ExecutionSessionClosedError
  >;
  /** Reads the service's planned build secrets under the same rules as its secret files. */
  readonly resolveBuildSecrets: (
    plan: Pick<AppPlanBase, "root" | "metadata">,
    service: Pick<ServicePlan, "name" | "buildSecrets">,
  ) => Effect.Effect<
    ReadonlyArray<ResolvedBuildSecret>,
    SecretStoreError | EnvironmentValueResolutionError | ExecutionPolicyError | ExecutionSessionClosedError
  >;
}

export class EnvironmentValueResolver extends Context.Service<
  EnvironmentValueResolver,
  {
    readonly openSession: () => Effect.Effect<EnvironmentValueResolverSession, never, Scope.Scope>;
  }
>()("@lando/core/EnvironmentValueResolver") {}
