import {
  type AbsolutePath,
  PortNumber,
  PortablePath,
  ProviderId,
  ServiceName,
  planAppIdentity,
  stampDataVersionImage,
} from "@lando/sdk/schema";
import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { versionedService } from "./data-version-support.ts";

export const alpha = ServiceName.make("alpha");
export const beta = ServiceName.make("beta");
export const peer = ServiceName.make("peer");
export const checkpointProvider = ProviderId.make("test");
export const storeA = "checkpoint-a";
export const storeB = "checkpoint-b";

export type CheckpointLayout =
  | "volumes"
  | "native"
  | "sqlite-on-volume"
  | "sqlite-subpath"
  | "sqlite-siblings"
  | "sqlite-siblings-subpath"
  | "postgres"
  | "postgres-unstamped"
  | "mariadb";

export const checkpointPlan = (root: AbsolutePath, layout: CheckpointLayout) => {
  const service = (name: ServiceName, store: string) =>
    (layout.startsWith("sqlite-") && name === alpha) ||
    (layout.startsWith("sqlite-siblings") && name === peer)
      ? makeServicePlanFixture({
          name,
          provider: checkpointProvider,
          sqlite: { path: PortablePath.make(name === peer ? "data/peer.sqlite" : "data/example.sqlite") },
          mounts: [
            {
              type: "bind",
              role: "app",
              source: root,
              target: PortablePath.make("/app"),
              readOnly: false,
              realization: "passthrough",
            },
            {
              type: "volume",
              store,
              target: PortablePath.make("/app/data"),
              readOnly: false,
              ...(layout === "sqlite-subpath" || (layout === "sqlite-siblings-subpath" && name === peer)
                ? { subpath: "nested" }
                : {}),
            },
          ],
        })
      : makeServicePlanFixture({
          name,
          provider: checkpointProvider,
          mounts: [{ type: "volume", store, target: PortablePath.make("/data"), readOnly: false }],
        });
  const secondService = () => {
    const family = layout === "postgres-unstamped" ? "postgres" : layout;
    if (family !== "postgres" && family !== "mariadb") return service(beta, storeB);
    const series = family === "mariadb" ? "11.4" : "16";
    const database = versionedService(
      makeServicePlanFixture({
        name: beta,
        type: `${family}:${series}`,
        provider: checkpointProvider,
        connection: {
          family,
          port: PortNumber.make(family === "postgres" ? 5432 : 3306),
          creds: { user: "test", password: "test", database: "test" },
        },
      }),
      { family, image: series, store: storeB },
    );
    return layout === "postgres-unstamped" && database.dataVersion !== undefined
      ? {
          ...database,
          dataVersion: stampDataVersionImage(database.dataVersion, { imageId: "fixture-image" }),
        }
      : database;
  };
  return makeAppliedAppPlanFixture({
    root,
    provider: checkpointProvider,
    services: {
      [alpha]: service(alpha, storeA),
      [beta]: secondService(),
      [peer]: service(peer, storeA),
    },
    stores: [storeA, storeB].map((name) => ({ name, scope: "app", kind: "data" })),
    routes: [alpha, beta].map((service) => ({
      hostname: `checkpoint-${service}.lndo.site`,
      priority: 65540,
      scheme: "http" as const,
      service,
      backend: { service, protocol: "http" as const, port: 80 },
    })),
    identity: planAppIdentity({ root }),
  });
};
