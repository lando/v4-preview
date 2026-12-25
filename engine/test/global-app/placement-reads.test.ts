import { afterEach, expect, test } from "bun:test";
import { APPLIED_STATE_VERSION } from "@lando/container-runtime/applied-state";
import { discardScratchRoots, globalReadsOnly, hostFixture, place } from "./placement-reads-support.ts";

afterEach(discardScratchRoots);

test.each([
  ["observe", "lando"],
  ["create", "lando"],
] as const)("%s finds the global app on non-default %s without reading other apps", async (mode, holder) => {
  // Given
  const host = await hostFixture({ global: { provider: holder, kind: "plan" } });
  // When
  const result = await place(mode, host.layer);
  // Then
  expect(result).toMatchObject(
    mode === "observe"
      ? { _tag: "Success", success: holder }
      : {
          _tag: "Failure",
          failure: { _tag: "AppPlacementError", desiredProviderId: "docker", realizedProviderId: holder },
        },
  );
  expect(host.opens.toSorted()).toEqual(globalReadsOnly.toSorted());
});

test.each(["observe", "create"] as const)(
  "%s follows the host provider when no provider holds a global record",
  async (mode) => {
    // Given
    const host = await hostFixture({});
    // When
    const result = await place(mode, host.layer);
    // Then
    expect(result).toMatchObject({ _tag: "Success", success: "docker" });
    expect(host.opens.toSorted()).toEqual(globalReadsOnly.toSorted());
  },
);

test.each([
  ["damaged", "ProviderUnavailableError", { operation: "applied-state.read" }],
  [
    "newer",
    "AppliedStateVersionError",
    { operation: "applied-state.read", storedVersion: APPLIED_STATE_VERSION + 1 },
  ],
] as const)("creation refuses a %s global record its provider owns", async (kind, tag, fields) => {
  // Given
  const host = await hostFixture({ global: { provider: "lando", kind }, owners: ["lando"] });
  // When
  const result = await place("create", host.layer);
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "GlobalAppError", cause: { _tag: tag, providerId: "lando", ...fields } },
  });
  expect(host.opens.filter((open) => !globalReadsOnly.includes(open))).toEqual([]);
});

test.each([
  ["observation of an owned record", "observe", ["lando"]],
  ["creation without ownership evidence", "create", []],
] as const)("%s passes over a damaged global record", async (_case, mode, owners) => {
  // Given
  const host = await hostFixture({ global: { provider: "lando", kind: "damaged" }, owners });
  // When
  const result = await place(mode, host.layer);
  // Then
  expect(result).toMatchObject({ _tag: "Success", success: "docker" });
  expect(host.opens.toSorted()).toEqual(globalReadsOnly.toSorted());
});
