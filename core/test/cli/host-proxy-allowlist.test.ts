import { describe, expect, test } from "bun:test";

import { HostProxyAllowlistConflictError } from "@lando/sdk/errors";
import { LIFECYCLE_COMMAND_IDS } from "@lando/sdk/schema";

import {
  HOST_PROXY_ALLOWLIST_FORBIDDEN_IDS,
  assertHostProxyAllowlistSafe,
  computeHostProxyRunLandoAllowlist,
  isHostProxyAllowlistForbidden,
} from "../../src/cli/allowlists/host-proxy.ts";
import {
  type BuiltInCommandMeta,
  HOST_PROXY_RUNLANDO_ALLOWLIST,
} from "../../src/cli/built-in-command-meta.ts";
import { builtInCommandEntries } from "../../src/cli/built-in-command-registry.ts";

const EXPECTED_ALLOWLIST = ["app:open"];

const liveMetas = (): ReadonlyArray<BuiltInCommandMeta> => builtInCommandEntries.map((entry) => entry.meta);

describe("host-proxy allowlist forbidden-id guard", () => {
  test("builds on the sdk lifecycle command id list", () => {
    for (const id of LIFECYCLE_COMMAND_IDS) {
      expect(HOST_PROXY_ALLOWLIST_FORBIDDEN_IDS).toContain(id);
    }
    expect(HOST_PROXY_ALLOWLIST_FORBIDDEN_IDS).toContain("apps:poweroff");
    expect(HOST_PROXY_ALLOWLIST_FORBIDDEN_IDS).toContain("meta:bun");
    expect(HOST_PROXY_ALLOWLIST_FORBIDDEN_IDS).toContain("meta:x");
  });

  test("flags every lifecycle command", () => {
    for (const id of [
      "app:start",
      "app:stop",
      "app:restart",
      "app:rebuild",
      "app:destroy",
      "apps:poweroff",
    ]) {
      expect(isHostProxyAllowlistForbidden(id)).toBe(true);
      expect(HOST_PROXY_ALLOWLIST_FORBIDDEN_IDS).toContain(id);
    }
  });

  test("flags meta:bun and meta:x", () => {
    expect(isHostProxyAllowlistForbidden("meta:bun")).toBe(true);
    expect(isHostProxyAllowlistForbidden("meta:x")).toBe(true);
  });

  test("does not flag app:open", () => {
    expect(isHostProxyAllowlistForbidden("app:open")).toBe(false);
  });
});

describe("assertHostProxyAllowlistSafe", () => {
  const makeSpec = (
    id: string,
    hostProxyAllowed: boolean | undefined,
  ): Pick<BuiltInCommandMeta, "id"> & { readonly hostProxyAllowed?: boolean } =>
    hostProxyAllowed === undefined ? { id } : { id, hostProxyAllowed };

  test("rejects a lifecycle command that self-allows", () => {
    expect(() => assertHostProxyAllowlistSafe(makeSpec("app:start", true))).toThrow(
      HostProxyAllowlistConflictError,
    );
    expect(() => assertHostProxyAllowlistSafe(makeSpec("app:destroy", true))).toThrow(
      HostProxyAllowlistConflictError,
    );
    expect(() => assertHostProxyAllowlistSafe(makeSpec("meta:bun", true))).toThrow(
      HostProxyAllowlistConflictError,
    );
  });

  test("allows a lifecycle command that does not self-allow", () => {
    expect(() => assertHostProxyAllowlistSafe(makeSpec("app:start", false))).not.toThrow();
    expect(() => assertHostProxyAllowlistSafe(makeSpec("app:start", undefined))).not.toThrow();
  });

  test("allows a safe command that self-allows", () => {
    expect(() => assertHostProxyAllowlistSafe(makeSpec("app:open", true))).not.toThrow();
  });
});

describe("host-proxy runLando allowlist derivation", () => {
  test("derives exactly the shipped opt-ins, sorted", () => {
    expect(computeHostProxyRunLandoAllowlist(liveMetas())).toEqual(EXPECTED_ALLOWLIST);
  });

  test("the derived allowlist matches the live computation", () => {
    expect([...HOST_PROXY_RUNLANDO_ALLOWLIST]).toEqual([...computeHostProxyRunLandoAllowlist(liveMetas())]);
  });

  test("app:open actually declares hostProxyAllowed", () => {
    const meta = liveMetas().find((candidate) => candidate.id === "app:open");
    expect(meta?.hostProxyAllowed).toBe(true);
  });

  test("derivation drops a removed allowlist entry", () => {
    const stripped = liveMetas().filter((meta) => meta.id !== "app:open");
    const derived = computeHostProxyRunLandoAllowlist(stripped);
    expect(derived).toEqual([]);
    expect([...HOST_PROXY_RUNLANDO_ALLOWLIST]).not.toEqual(derived);
  });

  test("no forbidden id is in the allowlist", () => {
    for (const id of HOST_PROXY_RUNLANDO_ALLOWLIST) {
      expect(isHostProxyAllowlistForbidden(id)).toBe(false);
    }
  });
});
