import { Effect } from "effect";
import type { LoadScopedLandofile, ProviderCapabilities } from "../schema/index.ts";
import { type AppPlanOptions, type AppPlanPurpose, AppPlanner } from "../services/planner.ts";
import { RuntimeProviderRegistry } from "../services/provider.ts";
import { makeTestRuntimeProvider } from "./provider-data-plane.ts";
import { makeTestRuntimeProviderRegistry } from "./runtime-provider-registry.ts";

/**
 * Plans through the real `AppPlanner` as if whichever provider the plan names answered live with
 * `capabilities`. For tests of what planning does with a capability set, not of how the planner
 * chooses one. `purpose` defaults to `create` for existing test callers.
 */
export const planWithCapabilities = (
  landofile: LoadScopedLandofile,
  capabilities: ProviderCapabilities,
  options?: Omit<AppPlanOptions, "capabilities" | "purpose"> & { readonly purpose?: AppPlanPurpose },
) =>
  AppPlanner.use((planner) =>
    planner.plan(landofile, {
      ...options,
      capabilities: "live",
      purpose: options?.purpose ?? "create",
    }),
  ).pipe(
    Effect.provideService(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        select: () => Effect.sync(() => ({ ...makeTestRuntimeProvider(), capabilities })),
      }),
    ),
  );
