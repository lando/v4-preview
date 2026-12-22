import { expect, test } from "bun:test";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { infoApp } from "../../src/operations/info.ts";
import { applied, container, leftoverHarness } from "./leftover-support.ts";

const workerInfo = async (observed: ReturnType<typeof container>) => {
  const harness = leftoverHarness([], {
    inspect: ({ service }) =>
      Effect.succeed(service === observed.service ? observed : container(service, { status: "running" })),
  });
  const { services } = await Effect.runPromise(
    withResolvedCwd(applied.root, infoApp()).pipe(Effect.provide(harness.layer)),
  );
  return services.find(({ service }) => service === "worker");
};

test.each([
  { status: "exited", reported: "stopped" },
  { status: "running", reported: "running" },
] as const)(
  "info reports a $status container the last start never recorded as $reported",
  async ({ status, reported }) => {
    const worker = await workerInfo(container("worker", { status }));

    expect(worker).toMatchObject({ status: reported, connections: [], routes: [] });
    expect(worker).not.toHaveProperty("url");
  },
);

test.each([
  { whose: "another app root", stranger: { appRoot: AbsolutePath.make(`${applied.root}-other`) } },
  { whose: "another Lando data root", stranger: { dataRoot: "/lando-data/theirs" } },
])("info does not report the state of a stopped container from $whose", async ({ stranger }) => {
  expect(await workerInfo(container("worker", stranger))).toMatchObject({ status: "unknown" });
});
