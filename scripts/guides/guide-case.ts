import type { ScenarioContext } from "@lando/core/testing";
import type { ScenarioProps } from "@lando/sdk/docs/components";
import type { Effect, Scope } from "effect";

/** The typed authoring surface for a test-only guide companion. */
export type GuideCase = Required<Pick<ScenarioProps, "id" | "reason" | "tags" | "layer">> &
  Pick<ScenarioProps, "platforms" | "timeout" | "skip" | "faults" | "projectUserMapping"> & {
    readonly run: (context: ScenarioContext) => Effect.Effect<void, unknown, Scope.Scope | ScenarioContext>;
  };
