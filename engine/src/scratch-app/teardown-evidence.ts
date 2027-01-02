import { ScratchAppError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  AppId,
  type AppPlanBase,
  type ResourceOwnership,
  planAppIdentity,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { ambiguousAppPlacement } from "../providers/app-placement.ts";
import { ownershipMismatch } from "../providers/app-plan-identity.ts";
import { decodeScratchExtension } from "./identity.ts";

/**
 * A cached plan locates the receipt and route owner. Without a receipt, check durable ownership
 * before falling back to independently observed orphans.
 */
export const resolveScratchTeardown = Effect.fn("ScratchApp.resolveTeardown")(function* (input: {
  readonly id: string;
  readonly lookupRoot: AbsolutePath;
  readonly plan?: AppPlanBase;
}) {
  const providers = yield* RuntimeProviderRegistry;
  const id = AppId.make(input.id);
  if (input.plan === undefined) {
    for (const provider of yield* providers.list) {
      const inventory = yield* providers.appliedStateInventory(provider);
      // The registry does not record which provider ran a scratch app, so a shared receipt
      // protects it as well as a per-app receipt that names it, even with no runtime online.
      if (inventory.unreadable.some((issue) => issue.appId === undefined || issue.appId === id))
        yield* providers.readAppliedPlanStrict({ id, provider });
    }
  }
  const teardown =
    input.plan === undefined
      ? yield* providers.resolveTeardownEvidence(input.lookupRoot, { kind: "scratch", id: input.id })
      : undefined;
  const plan = input.plan ?? (teardown?.kind === "applied" ? teardown.plan : undefined);
  if (plan !== undefined && plan.id !== input.id)
    return yield* Effect.fail(
      new ScratchAppError({
        operation: "destroy",
        message: "Cached scratch plan belongs to a different app.",
        remediation: "Repair the scratch plan cache, then run the same command again.",
      }),
    );
  let recorded = plan === undefined ? undefined : yield* providers.readAppliedPlanStrict(plan);
  let expectedProvider = plan?.provider;
  let ownership: ReadonlyArray<ResourceOwnership> =
    teardown?.kind === "absent" ? [] : (teardown?.ownership ?? []);
  if (input.plan !== undefined && recorded === undefined) {
    const otherProviders = (yield* providers.list).filter((provider) => provider !== input.plan?.provider);
    // Do not enumerate native resources until every provider the scanner could use has been checked.
    for (const provider of otherProviders) {
      const receipt = yield* providers.readAppliedPlanStrict({ id, provider });
      if (receipt === undefined) continue;
      if (recorded !== undefined)
        return yield* ambiguousAppPlacement(
          { kind: "scratch", id, root: input.lookupRoot },
          input.lookupRoot,
          [recorded.provider, provider],
        );
      recorded = receipt;
      expectedProvider = provider;
    }
    if (recorded === undefined) {
      const hints: ResourceOwnership[] = [];
      for (const provider of [input.plan.provider, ...otherProviders]) {
        const targeted = yield* providers.resourceOwnership?.(provider, input.lookupRoot) ??
          Effect.succeed(undefined);
        if (targeted === undefined) continue;
        const mismatch = ownershipMismatch(targeted, provider, input.lookupRoot);
        if (mismatch !== undefined) return yield* mismatch;
        if (targeted.appIds.includes(id)) hints.push(targeted);
      }
      ownership = hints;
    }
  }
  if (
    recorded !== undefined &&
    (recorded.id !== id ||
      decodeScratchExtension(recorded)?.id !== id ||
      recorded.provider !== expectedProvider ||
      planAppIdentity(recorded).appRoot !== input.lookupRoot)
  )
    return yield* new ScratchAppError({
      operation: "destroy",
      message: "The applied scratch receipt belongs to a different provider or workspace root.",
      remediation: "Restore the matching scratch workspace record before retrying.",
    });
  return {
    plan: recorded !== undefined && recorded.provider !== plan?.provider ? recorded : plan,
    recorded,
    ownership,
    inventoryOnly: recorded === undefined && (ownership.length > 0 || teardown?.kind === "owned"),
  };
});
