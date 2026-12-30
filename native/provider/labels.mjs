// Capture reference labels for the scoped observer tests.
import assert from "node:assert/strict";
import { serviceCreateLabels } from "./container-runtime/src/service-create-labels.ts";
import { serviceContainerOwnershipLabels } from "./container-runtime/src/service-container-ownership.ts";

import { dockerEngineIdentity, podmanEngineIdentity } from "./container-runtime/src/engine-identity.ts";
import { podmanVersionMeetsFloor, MINIMUM_PODMAN_VERSION } from "./container-runtime/src/podman/version-floor.ts";

const podman = process.argv[2] === "podman";
const dataRoot = podman ? "/synthetic/PRIVATE-data" : undefined;
const plan = {
  id: "demo", root: "/synthetic/demo", provider: podman ? "podman" : "docker",
  extensions: {}, identity: { dataRoot },
};
const service = { name: "web", mounts: [], environment: {}, extensions: {} };
const { planned } = serviceCreateLabels(plan, service);
assert.equal(planned["dev.lando.provider"], undefined);
assert(serviceContainerOwnershipLabels(planned, {
  app: plan.id, appRoot: plan.root, service: service.name, providerId: plan.provider, dataRoot,
}));
if (!podman) {
  console.log(JSON.stringify(planned));
} else {
  const info = {
    version: { Version: "podman version 6.1.2-dev" },
    host: { hostname: "PRIVATE-host", security: { rootless: true } },
    store: { graphRoot: "/synthetic/PRIVATE-storage", runRoot: "/synthetic/PRIVATE-run" },
  };
  const alias = structuredClone(info);
  alias.store.runRoot = "/synthetic/PRIVATE-other-run";
  const replaced = structuredClone(info);
  replaced.store.graphRoot += "-replacement";
  const renamed = structuredClone(info);
  renamed.host.hostname += "-renamed";
  const compatibility = { BuildahVersion: null, ID: "PRIVATE-random", Name: info.host.hostname,
    DockerRootDir: info.store.graphRoot };
  const first = podmanEngineIdentity(info, "unix:///synthetic/a");
  assert(first);
  assert.equal(first.fingerprint, podmanEngineIdentity(alias, "unix:///synthetic/b")?.fingerprint);
  assert.equal(first.fingerprint, dockerEngineIdentity(compatibility, "unix:///synthetic/b")?.fingerprint);
  assert.notEqual(first.fingerprint, podmanEngineIdentity(replaced, "unix:///synthetic/a")?.fingerprint);
  assert.notEqual(first.fingerprint, podmanEngineIdentity(renamed, "unix:///synthetic/a")?.fingerprint);
  assert.equal(podmanEngineIdentity({ host: info.host }, "unix:///synthetic/a"), undefined);
  assert(podmanVersionMeetsFloor(info.version.Version, MINIMUM_PODMAN_VERSION));
  assert(!podmanVersionMeetsFloor("5.9.9", MINIMUM_PODMAN_VERSION));
  console.log(JSON.stringify({ info, alias, replaced, renamed, compatibility, fingerprint: first.fingerprint,
    labels: planned, dataRoot }));
}
