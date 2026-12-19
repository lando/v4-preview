import { expect, test } from "bun:test";
import { execContainerEndedWarning } from "@lando/sdk/services";

test.each([
  { state: "running" as const, outcome: /restarted/u },
  { state: "paused" as const, outcome: /restarted/u },
  { state: "exited" as const, outcome: /stopped \(exited\)/u },
  { state: "absent" as const, outcome: /stopped \(absent\)/u },
])("builds the container-ended warning for state $state", ({ state, outcome }) => {
  const warning = execContainerEndedWarning("worker", { state });

  expect(warning).toMatchObject({
    code: "LANDO_EXEC_CONTAINER_ENDED",
    message: expect.stringMatching(outcome),
    remediation: "Run `lando logs -s worker` to see why the container stopped.",
    context: { service: "worker", state },
  });
});
