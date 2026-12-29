import { markSeedVolumePreparation } from "@lando/container-runtime/seed-volume-preparation";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  type VolumeIdentity,
  appIdentityKey,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { harnessCapabilities, plan, web } from "./start-progress-topology-support.ts";

const app = (name: string): AppPlan => {
  const root = AbsolutePath.make(makeProcessTestDir("lando-test-worktree-seed-"));
  const store = `${name}-data`;
  return {
    ...plan,
    id: AppId.make(name),
    name,
    slug: name,
    root,
    identity: { appRoot: root, ownerKey: appIdentityKey("owner", root), dataName: name },
    services: {
      [web.name]: {
        ...web,
        mounts: [
          { type: "volume", store, target: PortablePath.make("/data"), readOnly: false, origin: "service" },
        ],
      },
    },
    stores: [{ name: store, kind: "data", scope: "app" }],
  };
};

const volume = (app: AppPlan): VolumeIdentity => ({
  ownerRoot: app.root,
  nativeName: `${app.name}-data`,
  coordinationKey: `engine/${app.name}`,
  generation: crypto.randomUUID(),
  origin: "created",
});

export type SourceFault = "held" | "recovery" | "unproven";

export const provisionVolumes = (fault?: SourceFault) => {
  const source = app("shop");
  const target = app("shop-feature");
  const original = volume(source);
  let running = fault === "held";
  let destination: VolumeIdentity | undefined;
  const operations: string[] = [];
  const providerOverrides: Partial<RuntimeProviderShape> = {
    capabilities: { ...harnessCapabilities, ephemeralServiceRun: true, artifactPull: true },
    runEphemeralService: () => Stream.die("An interrupted seed must not launch a one-off"),
    volumeHolders: ({ app }) =>
      Effect.succeed(running && app === source.id ? [{ id: "own", name: "shop-web" }] : []),
    pullArtifact: ({ ref }) =>
      Effect.succeed({ ref, providerId: source.provider, digest: ref.slice(ref.indexOf("@") + 1) }),
    run: () =>
      Effect.sync(() => {
        operations.push("recover");
        return {
          exitCode: fault === "recovery" ? 1 : 0,
          stdout: "lando-volume-reconcile:finished-swap\n",
          stderr: "",
        };
      }),
    suspend: () =>
      Effect.sync(() => {
        operations.push("suspend");
        running = false;
      }),
    resume: () =>
      Effect.sync(() => {
        operations.push("resume");
        running = true;
      }),
  };
  markSeedVolumePreparation(providerOverrides);
  const inspect: RuntimeProviderShape["inspect"] = ({ app, service }) =>
    Effect.succeed({
      app,
      service,
      providerId: target.provider,
      status: app !== source.id || running ? "running" : fault === "held" ? "exited" : "absent",
      ...(app === source.id && fault === "held"
        ? { appRoot: source.root, containerId: "own", imageIdentity: "image" }
        : {}),
      publications: { status: "unknown" },
    });
  const listVolumes: RuntimeProviderShape["listVolumes"] = () =>
    Effect.succeed(
      destination === undefined
        ? []
        : [{ ref: { app: target.id, store: destination.nativeName }, identity: destination }],
    );
  const locateVolume: RuntimeProviderShape["locateVolume"] = ({ app }) =>
    Effect.sync(() => {
      const identity = app === source.id ? original : destination;
      return identity === undefined
        ? {
            coordinationKey: `engine/${target.name}`,
            nativeName: `${target.name}-data`,
            presence: "absent" as const,
          }
        : {
            coordinationKey: identity.coordinationKey,
            nativeName: identity.nativeName,
            presence: "present" as const,
            ...(app === source.id && fault === "unproven" ? {} : { identity }),
          };
    });
  return {
    source,
    target,
    original,
    operations,
    harness: { providerOverrides, inspect, listVolumes, locateVolume, onStop: () => operations.push("stop") },
    createDestination: () => {
      destination = volume(target);
      return destination;
    },
    removeDestination: () => {
      destination = undefined;
    },
  };
};
