import { expect, test } from "bun:test";
import { SCRATCH_LABEL } from "@lando/container-runtime/labels";
import { projectInventoryEntries } from "@lando/engine/operations/list-apps-entries";
import { AbsolutePath, AppId, ProviderId, ServiceName } from "@lando/sdk/schema";

test("preserves scratch identity when projecting observed runtime containers", () => {
  // Given: a scratch container and a regular app with a scratch-prefixed name.
  const providerId = ProviderId.make("lando");
  const { running } = projectInventoryEntries({
    appliedPlans: [],
    snapshots: [
      {
        providerId,
        runtimeObservation: { state: "running" },
        appliedPlans: [],
        volumes: [],
        services: [
          {
            app: AppId.make("scratch-ephemeral"),
            appRoot: AbsolutePath.make("/tmp/scratch-ephemeral"),
            service: ServiceName.make("web"),
            providerId,
            status: "running",
            labels: { "dev.lando.app": "scratch-ephemeral", [SCRATCH_LABEL]: "TRUE" },
            publications: { status: "unknown" },
          },
          {
            app: AppId.make("scratch-project"),
            appRoot: AbsolutePath.make("/tmp/scratch-project"),
            service: ServiceName.make("web"),
            providerId,
            status: "running",
            labels: { "dev.lando.app": "scratch-project" },
            publications: { status: "unknown" },
          },
        ],
      },
    ],
  });
  // Then: lifecycle projection uses the label instead of guessing from an app name.
  expect(running.find((app) => app.appId === "scratch-ephemeral")?.scratch).toBe(true);
  expect(running.find((app) => app.appId === "scratch-project")?.scratch).not.toBe(true);
});
