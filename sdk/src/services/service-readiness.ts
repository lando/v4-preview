import { Context, type Effect } from "effect";
import type {
  ExecutionPolicyError,
  ExecutionSessionClosedError,
  HealthcheckTargetUnsupportedError,
  HostApprovalRequiredError,
  ServiceNotReadyError,
} from "../errors/index.ts";
import type { AppPlanBase, ServiceName } from "../schema/index.ts";
import type { RuntimeProviderShape } from "./provider.ts";

/** Wait for the selected services' effective readiness in an already applied plan. */
export class ServiceReadiness extends Context.Service<
  ServiceReadiness,
  {
    readonly wait: (options: {
      readonly provider: RuntimeProviderShape;
      readonly plan: AppPlanBase;
      readonly services: ReadonlyArray<ServiceName>;
    }) => Effect.Effect<
      void,
      | ServiceNotReadyError
      | HealthcheckTargetUnsupportedError
      | HostApprovalRequiredError
      | ExecutionPolicyError
      | ExecutionSessionClosedError
    >;
  }
>()("@lando/core/ServiceReadiness") {}
