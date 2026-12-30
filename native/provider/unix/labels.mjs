import assert from "node:assert/strict";
import { serviceCreateLabels } from "./container-runtime/src/service-create-labels.ts";
import { serviceContainerOwnershipLabels } from "./container-runtime/src/service-container-ownership.ts";

const plan = { id: "demo", root: "/synthetic/demo", provider: "docker", extensions: {} };
const service = { name: "web", mounts: [], environment: {}, extensions: {} };
const { planned } = serviceCreateLabels(plan, service);
assert.equal(planned["dev.lando.provider"], undefined);
assert(serviceContainerOwnershipLabels(planned, {
  app: plan.id, appRoot: plan.root, service: service.name, providerId: plan.provider,
}));
console.log(JSON.stringify(planned));
