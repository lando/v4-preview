import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { BindOutcome } from "../src/port-acquisition.ts";
import { probeCurrent, resolveTryLists } from "../src/port-acquisition-helpers.ts";
import { persistPortAcquisition } from "../src/port-acquisition-state.ts";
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
  test("a fallback names both listeners in one process walk and rechecks on rescan", async () => {
    const { dependencies } = harness();
    const { classifyOverride: _realProbes, ...socketProxy } = dependencies.socketProxy;
    const reads: string[] = [];
    let http = "nginx";
    const procWalk: ProcWalk = {
      names: async (path) => {
        reads.push(path);
        return path === "/proc" ? ["42", "43"] : ["3"];
      },
      text: async (path) => {
        reads.push(path);
        if (path === "/proc/net/tcp") return "0: 0100007F:0050 0 0A 0 0 0 0 0 801";
        if (path === "/proc/net/tcp6") return "1: 00000000000000000000000000000000:01BB 0 0A 0 0 0 0 0 4431";
        if (path === "/proc/42/comm") return "caddy";
        if (path === "/proc/43/comm") return http;
        return undefined;
      },
      link: async (path) => (path === "/proc/42/fd/3" ? "socket:[4431]" : "socket:[801]"),
    };
    const probing = {
      ...dependencies,
      socketProxy,
      procWalk,
      probeBind: (_host: string, port: number) =>
        Effect.succeed<BindOutcome>(
          port === 80 || port === 443 ? { kind: "EADDRINUSE", code: "EADDRINUSE" } : { kind: "success" },
        ),
    };
    const rescan = () => Effect.runPromise(persistPortAcquisition(probing, { rescan: true }));
    const first = await rescan();
    expect(first.notices[0]?.message).toContain("nginx");
    expect(first.notices[0]?.message).toContain("Caddy");
    expect(reads.filter((path) => path === "/proc")).toHaveLength(1);
    expect(reads.filter((path) => path.startsWith("/proc/net/"))).toEqual([
      "/proc/net/tcp",
      "/proc/net/tcp6",
    ]);

    // A provider without ownership evidence must expand the partial check to every candidate.
    await Effect.runPromise(persistPortAcquisition(probing));
    expect(reads.filter((path) => path === "/proc")).toHaveLength(2);

    http = "httpd";
    const second = await rescan();
    expect(second.notices[0]?.message).toContain("Apache");
    expect(reads.filter((path) => path === "/proc")).toHaveLength(3);
  });

  test("a listener on another address is not named for the router's bind address", async () => {
    expect(await httpHolderFor("127.0.0.1")).toBeUndefined();
  });

  test("any listener on the port is named when the router binds the wildcard", async () => {
    expect(await httpHolderFor("0.0.0.0")).toBe("nginx");
  });
});
