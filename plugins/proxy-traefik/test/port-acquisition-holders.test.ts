import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { BindOutcome } from "../src/port-acquisition.ts";
import { probeCurrent, resolveTryLists } from "../src/port-acquisition-helpers.ts";
import type { ProcWalk } from "../src/proc-walk.ts";
import { harness } from "./socket-proxy-plan-fixture.ts";

/** `/proc` with nginx listening on 192.168.192.11:80 (`0BC0A8C0` is that address in host byte order). */
const nginxOnLanAddress: ProcWalk = {
  names: async (path) => (path === "/proc" ? ["42"] : path === "/proc/42/fd" ? ["3"] : undefined),
  text: async (path) =>
    new Map([
      [
        "/proc/net/tcp",
        "  sl  local_address\n   0: 0BC0A8C0:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 808080",
      ],
      ["/proc/42/comm", "nginx\n"],
    ]).get(path),
  link: async (path) => (path === "/proc/42/fd/3" ? "socket:[808080]" : undefined),
};

const httpHolderFor = async (bindAddress: string) => {
  const { dependencies } = harness();
  const { classifyOverride: _realProbes, ...socketProxy } = dependencies.socketProxy;
  const probing = {
    ...dependencies,
    socketProxy,
    router: { bindAddress },
    procWalk: nginxOnLanAddress,
    probeBind: (_host: string, port: number) =>
      Effect.succeed<BindOutcome>(
        port === 80 ? { kind: "EADDRINUSE", code: "EADDRINUSE" } : { kind: "success" },
      ),
  };
  const probed = await Effect.runPromise(
    probeCurrent(probing, resolveTryLists(probing), { holders: "occupied" }),
  );
  return probed.http.holder;
};

describe("router occupancy holders", () => {
  test("a listener on another address is not named for the router's bind address", async () => {
    expect(await httpHolderFor("127.0.0.1")).toBeUndefined();
  });

  test("any listener on the port is named when the router binds the wildcard", async () => {
    expect(await httpHolderFor("0.0.0.0")).toBe("nginx");
  });
});
