import { mapFailures } from "@lando/sdk/command-result";
import type { ScratchAppError } from "@lando/sdk/errors";
import type { AppPlanBase, BindMountPlan } from "@lando/sdk/schema";
import { Effect } from "effect";
import { planAppKind } from "../providers/app-placement.ts";
import { isCanonicalScratchId } from "../scratch-app/identity.ts";
import {
  type RootPin,
  missingProjectApproval,
  pinProjectApprovalRoot,
  verifyNativeProjectRootPin,
} from "./authorize.ts";

interface ScratchDirectoryPin {
  readonly root: string;
  readonly verify: Effect.Effect<void, ScratchAppError>;
}

interface ScratchInfrastructureMount {
  readonly role: "template-source" | "destination-workspace";
  readonly service: string;
  readonly mount: BindMountPlan;
}

const scratchInfrastructure = new WeakMap<
  AppPlanBase["metadata"],
  {
    readonly id: AppPlanBase["id"];
    readonly root: AppPlanBase["root"];
    readonly primaryService?: NonNullable<AppPlanBase["primaryService"]>;
    readonly mounts: readonly Pick<ScratchInfrastructureMount, "service" | "mount">[];
    readonly verify: Effect.Effect<void, ScratchAppError | ReturnType<typeof missingProjectApproval>>;
  }
>();

const exactMount = (plan: AppPlanBase, service: string, mount: BindMountPlan): boolean => {
  const matches = Object.values(plan.services)
    .find(({ name }) => name === service)
    ?.mounts.filter(({ target }) => target === mount.target);
  return matches?.length === 1 && Bun.deepEquals(matches[0], mount, true);
};

/** Attach scratch-owner infrastructure after authored planning, before the retained invocation applies. */
export const rememberScratchInfrastructureMounts = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  input: {
    readonly managedRoot: ScratchDirectoryPin;
    readonly mounts: readonly (ScratchInfrastructureMount & { readonly sourcePin: ScratchDirectoryPin })[];
  },
) {
  const { managedRoot, mounts } = input;
  const failure = missingProjectApproval(plan.root, [
    { kind: "scratch-infrastructure", file: plan.metadata.source, path: [] },
  ]);
  if (
    planAppKind(plan) !== "scratch" ||
    !isCanonicalScratchId(plan.id) ||
    managedRoot.root !== plan.root ||
    mounts.length === 0 ||
    new Set(mounts.map(({ sourcePin }) => sourcePin.root)).size !== mounts.length ||
    new Set(mounts.map(({ role }) => role)).size !== mounts.length
  )
    return yield* failure;
  for (const { role, service, mount, sourcePin } of mounts) {
    if (
      sourcePin.root !== mount.source ||
      sourcePin.root === plan.root ||
      mount.readOnly !== (role === "template-source") ||
      mount.createHostPath !== false ||
      mount.realization !== "passthrough" ||
      mount.origin !== "authored" ||
      mount.role !== undefined ||
      (mount.includes?.length ?? 0) !== 0 ||
      !exactMount(plan, service, mount)
    )
      return yield* failure;
  }
  const verify = managedRoot.verify.pipe(
    Effect.andThen(Effect.forEach(mounts, ({ sourcePin }) => sourcePin.verify, { discard: true })),
  );
  yield* verify.pipe(mapFailures(() => failure));
  scratchInfrastructure.set(plan.metadata, {
    id: plan.id,
    root: plan.root,
    mounts: structuredClone(mounts.map(({ role, service, mount }) => ({ role, service, mount }))),
    verify,
  });
});

/** Record the exact bind added for the caller's explicit --mount-cwd request. */
export const rememberExplicitScratchCwd = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  target: string,
  hostCwd: string,
  sourcePin: RootPin,
) {
  const failure = missingProjectApproval(plan.root, [
    { kind: "scratch-infrastructure", file: plan.metadata.source, path: [] },
  ]);
  const service = plan.primaryService;
  const mount =
    service === undefined
      ? undefined
      : plan.services[service]?.mounts.find(
          (entry): entry is BindMountPlan => entry.type === "bind" && entry.target === target,
        );
  if (
    planAppKind(plan) !== "scratch" ||
    !isCanonicalScratchId(plan.id) ||
    service === undefined ||
    mount === undefined ||
    mount.source !== hostCwd ||
    mount.origin !== "authored" ||
    mount.readOnly ||
    mount.realization !== "passthrough" ||
    mount.createHostPath !== false ||
    !exactMount(plan, service, mount)
  )
    return yield* failure;
  const planPin = yield* Effect.tryPromise({
    try: () => pinProjectApprovalRoot(plan.root),
    catch: () => failure,
  });
  const verify = Effect.tryPromise({
    try: async () => {
      await verifyNativeProjectRootPin(planPin, plan.root);
      await verifyNativeProjectRootPin(sourcePin, hostCwd);
    },
    catch: () => failure,
  });
  yield* verify;
  scratchInfrastructure.set(plan.metadata, {
    id: plan.id,
    root: plan.root,
    primaryService: service,
    mounts: [{ service, mount: structuredClone(mount) }],
    verify,
  });
});

export const verifiedScratchInfrastructure = Effect.fnUntraced(function* (plan: AppPlanBase) {
  const proof = scratchInfrastructure.get(plan.metadata);
  if (proof === undefined) return undefined;
  const valid =
    planAppKind(plan) === "scratch" &&
    proof.id === plan.id &&
    proof.root === plan.root &&
    (proof.primaryService === undefined || proof.primaryService === plan.primaryService) &&
    proof.mounts.every(({ service, mount }) => exactMount(plan, service, mount)) &&
    (yield* Effect.result(proof.verify))._tag === "Success";
  if (!valid)
    return yield* missingProjectApproval(plan.root, [
      {
        kind: "scratch-infrastructure",
        file: plan.metadata.source,
        path: [],
      },
    ]);
  return proof.mounts;
});
