import { expect, test } from "bun:test";
import { PortablePath, type ServicePlan } from "@lando/sdk/schema";
import { CONTAINER_HELPER_TARGET, containerHelperBindSource } from "../src/container-helper.ts";
import { hasContainerHelperMount } from "../src/container-helper-mount-proof.ts";
import { HELPER_SOURCE_LABEL } from "../src/labels.ts";

const delivery = { source: "/helpers/linux-x64", target: CONTAINER_HELPER_TARGET };
// What Docker Desktop's proxy reports for a WSL bind it rewrote on the way in.
const rewrittenSource = "/run/desktop/mnt/host/wsl/helpers/linux-x64";

const mount = (overrides: Record<string, unknown> = {}) => ({
  Type: "bind",
  Source: delivery.source,
  Destination: delivery.target,
  RW: false,
  ...overrides,
});

const label = (source: string) => ({ [HELPER_SOURCE_LABEL]: source });

test("a plain engine's exact read-only helper bind is accepted without the label", () => {
  expect(hasContainerHelperMount({ mounts: [mount()], labels: {} }, delivery)).toBe(true);
  // Some engines omit the type; an exact source needs no further evidence.
  expect(
    hasContainerHelperMount(
      { mounts: [{ Source: delivery.source, Destination: delivery.target, RW: false }], labels: {} },
      delivery,
    ),
  ).toBe(true);
});

test("a proxy-rewritten source is accepted when the create-time label proves the delivery", () => {
  const container = {
    mounts: [mount({ Source: rewrittenSource })],
    labels: label(delivery.source),
  };
  expect(hasContainerHelperMount(container, delivery)).toBe(true);
});

test("a label naming another source does not prove a rewritten mount", () => {
  const container = {
    mounts: [mount({ Source: rewrittenSource })],
    labels: label("/elsewhere/linux-x64"),
  };
  expect(hasContainerHelperMount(container, delivery)).toBe(false);
});

test("a rewritten source stays refused without a proven bind type", () => {
  const container = {
    mounts: [{ Source: rewrittenSource, Destination: delivery.target, RW: false }],
    labels: label(delivery.source),
  };
  expect(hasContainerHelperMount(container, delivery)).toBe(false);
});

test.each([
  ["a writable bind", mount({ RW: true })],
  ["a mount with no read-only flag", { Type: "bind", Source: delivery.source, Destination: delivery.target }],
  ["a volume", mount({ Type: "volume", Source: rewrittenSource })],
  ["a tmpfs", { Type: "tmpfs", Destination: delivery.target }],
  ["an unknown mount type", mount({ Type: "npipe" })],
])("refuses %s at the helper target", (_label, entry) => {
  expect(hasContainerHelperMount({ mounts: [entry], labels: label(delivery.source) }, delivery)).toBe(false);
});

test("refuses two mounts at the helper target, even when one matches", () => {
  expect(
    hasContainerHelperMount(
      {
        mounts: [mount(), mount({ Source: rewrittenSource })],
        labels: label(delivery.source),
      },
      delivery,
    ),
  ).toBe(false);
});

test("refuses a container with no mount at the helper target, whatever it is labelled", () => {
  const other = mount({ Destination: "/app" });
  expect(hasContainerHelperMount({ mounts: [other], labels: label(delivery.source) }, delivery)).toBe(false);
});

test("only the integration bind at the helper target records the delivery source", () => {
  const authored: ServicePlan["mounts"][number] = {
    type: "bind",
    origin: "authored",
    source: "/authored/helper",
    target: PortablePath.make(CONTAINER_HELPER_TARGET),
    readOnly: false,
    realization: "passthrough",
  };
  const integration: ServicePlan["mounts"][number] = {
    type: "bind",
    origin: "integration",
    source: delivery.source,
    target: PortablePath.make(CONTAINER_HELPER_TARGET),
    readOnly: true,
    realization: "passthrough",
  };
  expect(containerHelperBindSource([authored, integration])).toBe(delivery.source);
  expect(containerHelperBindSource([authored])).toBeUndefined();
});
