import { expect, test } from "bun:test";
import { CONTAINER_HELPER_TARGET } from "@lando/container-runtime/container-helper";
import { PortablePath } from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { runInfo, service } from "./info-storage-fixture.ts";

const HELPER = "/host/cache/container-helper/linux-x64";
const bind = (source: string, target: string) => ({ type: "bind" as const, source, target, readOnly: true });
const helperBinds = [
  bind(HELPER, CONTAINER_HELPER_TARGET),
  bind(`${HELPER}/shims/lando-create-project`, "/usr/local/bin/lando-create-project"),
  bind(`${HELPER}/profile/path.sh`, "/etc/profile.d/zz-lando-service-path.sh"),
];

test("omits the helper files Lando binds into every service and keeps other runtime binds", async () => {
  const others = [
    bind("/host/tools/lando-create-project", "/usr/local/bin/lando-create-project"),
    bind(`${HELPER}-copy/notes.txt`, "/notes.txt"),
  ];
  const { row } = await runInfo(service, { status: "present", mounts: [...helperBinds, ...others] });
  expect(row?.mounts?.map(({ source }) => source)).toEqual(others.map(({ source }) => source));
});

test("keeps a planned mount whose source is inside the helper directory", async () => {
  const [, shim] = helperBinds;
  if (shim === undefined) throw new Error("Missing shim fixture");
  const selected = makeServicePlanFixture({
    ...service,
    mounts: [{ ...shim, target: PortablePath.make(shim.target), realization: "passthrough" }],
  });
  const { row } = await runInfo(selected, { status: "present", mounts: helperBinds });
  expect(row?.mounts).toEqual([{ ...shim, origin: "planned", observation: "present", lifetime: "retained" }]);
});
