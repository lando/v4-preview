import type { PodmanApiClient } from "@lando/container-runtime/engine-api";
import { APP_LABEL } from "@lando/container-runtime/labels";
import { sameRealpath } from "@lando/paths";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  type AppPlanBase,
  type FileSyncSessionSpec,
  fileSyncVolumeName,
  hasStructuralFileSyncCoverage,
  landoNativeAppSlug,
} from "@lando/sdk/schema";
import type { AppliedFileSyncInspection } from "@lando/sdk/services";
import { Effect } from "effect";

import { inspectAppliedPlan } from "./applied-state.ts";

export const verifiedFileSyncSessions = (
  plan: AppPlanBase,
): ReadonlyArray<FileSyncSessionSpec> | undefined => {
  if (!hasStructuralFileSyncCoverage(plan, { pathEquals: sameRealpath })) return undefined;
  return plan.fileSync.map(({ session }) => session);
};

const expectedVolumeNames = (plan: AppPlanBase): ReadonlySet<string> =>
  new Set(
    plan.fileSync.map(({ session }) =>
      fileSyncVolumeName(
        landoNativeAppSlug({ slug: plan.name, kind: session.app.kind, extensions: plan.extensions }),
        session.service,
        session.mountKey,
      ),
    ),
  );

const syncVolumeEvidence = (body: string, plan: AppPlanBase): "none" | "accelerated" | "unknown" => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return "unknown";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "unknown";
  const volumes = Reflect.get(parsed, "Volumes");
  if (volumes === null) return "none";
  if (!Array.isArray(volumes)) return "unknown";
  const expected = expectedVolumeNames(plan);
  const appPrefix = `${landoNativeAppSlug({
      slug: plan.name,
      kind: plan.fileSync[0]?.session.app.kind,
      extensions: plan.extensions,
    })}-`.replace(
    /[^a-zA-Z0-9_.-]/gu,
    "-",
  );
  const plausiblePreviousSyncName = (name: string): boolean =>
    name.startsWith(appPrefix) && (name.endsWith("-app-mount") || /-mount-[0-9a-f]{8}$/u.test(name));
  for (const item of volumes) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return "unknown";
    const name = Reflect.get(item, "Name");
    const labels = Reflect.get(item, "Labels");
    if (typeof name !== "string") return "unknown";
    if (labels !== null && labels !== undefined && (typeof labels !== "object" || Array.isArray(labels)))
      return "unknown";
    const app = labels === null || labels === undefined ? undefined : Reflect.get(labels, APP_LABEL);
    const kind =
      labels === null || labels === undefined ? undefined : Reflect.get(labels, "dev.lando.sync.kind");
    if (app === String(plan.id) && kind === "volume") return "accelerated";
    if (expected.has(name) || plausiblePreviousSyncName(name)) return "unknown";
  }
  return "none";
};

/** Inspect durable provider state and managed Podman volumes before changing mount realization. */
export const inspectAppliedFileSync = Effect.fnUntraced(function* (
  stateStore: PluginStateStore,
  api: Pick<PodmanApiClient, "request">,
  plan: AppPlanBase,
): Effect.fn.Return<AppliedFileSyncInspection> {
  const prior = yield* inspectAppliedPlan(stateStore, plan.id);
  if (prior.status === "unreadable" || prior.status === "newer-version")
    return { status: "unknown" } as const;
  if (prior.status === "readable") {
    if (prior.plan.id !== plan.id || prior.plan.root !== plan.root) return { status: "unknown" } as const;
    const sessions = verifiedFileSyncSessions(prior.plan);
    if (sessions !== undefined) {
      const engineIds = [...new Set(prior.plan.fileSync.map((entry) => entry.engineId))];
      if (engineIds.length !== 1 || engineIds[0] === undefined) return { status: "unknown" } as const;
      return { status: "accelerated", engineId: engineIds[0], sessions } as const;
    }
    if (
      prior.plan.fileSync.length > 0 ||
      Object.values(prior.plan.services).some((service) =>
        service.mounts.some((mount) => mount.type === "bind" && mount.realization === "accelerated"),
      )
    )
      return { status: "unknown" } as const;
  }
  if (api.request === undefined) return { status: "unknown" } as const;
  const response = yield* api
    .request({ method: "GET", path: "/volumes" })
    .pipe(Effect.catch(() => Effect.succeed(undefined)));
  if (response === undefined || response.status !== 200) return { status: "unknown" } as const;
  const evidence = syncVolumeEvidence(response.body, plan);
  if (evidence !== "none") return { status: "unknown" } as const;
  return { status: prior.status === "readable" ? "ordinary" : "missing" } as const;
});
