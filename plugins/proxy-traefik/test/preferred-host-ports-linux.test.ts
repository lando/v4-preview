import { describe, expect, test } from "bun:test";

import type { ProcWalk } from "../src/leftover-proxy-ports-linux.ts";
import { classifyPreferredHostHolderKind, identifyAnyPortHolder } from "../src/preferred-host-ports-linux.ts";

const TCP_HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const TCP_LISTEN_ANY_80_TABLE = [
  TCP_HEADER,
  "   0: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 808080 1 0000000000000000 100 0 0 10 0",
].join("\n");

const walkFrom = (files: Readonly<Record<string, string | ReadonlyArray<string>>>): ProcWalk => ({
  names: async (path) => {
    const value = files[path];
    return Array.isArray(value) ? value : undefined;
  },
  text: async (path) => {
    const value = files[path];
    return typeof value === "string" ? value : undefined;
  },
  link: async (path) => {
    const value = files[path];
    return typeof value === "string" ? value : undefined;
  },
});

/** `/proc/net/tcp*` local addresses: each 32-bit word in little-endian host order. */
const PROC_ADDRESS = {
  "0.0.0.0": "00000000",
  "127.0.0.1": "0100007F",
  "192.168.192.11": "0BC0A8C0",
  "::": "00000000000000000000000000000000",
  "::1": "00000000000000000000000001000000",
  "::ffff:127.0.0.1": "0000000000000000FFFF00000100007F",
  "fd00::5": "000000FD000000000000000005000000",
} as const;

type ListenerAddress = keyof typeof PROC_ADDRESS;

type Listener = { readonly address: ListenerAddress; readonly comm: string; readonly state?: "0A" | "01" };

/** One process per listener, each holding its own socket on port 80; listeners keep table order. */
const walkWithListeners = (listeners: ReadonlyArray<Listener>): ProcWalk => {
  const files: Record<string, string | ReadonlyArray<string>> = {
    "/proc": listeners.map((_, index) => String(100 + index)),
  };
  const rows = { tcp: [TCP_HEADER], tcp6: [TCP_HEADER] };
  listeners.forEach((listener, index) => {
    const pid = 100 + index;
    const inode = 5000 + index;
    const hex = PROC_ADDRESS[listener.address];
    (hex.length === 8 ? rows.tcp : rows.tcp6).push(
      `   ${index}: ${hex}:0050 00000000:0000 ${listener.state ?? "0A"} 00000000:00000000 00:00000000 00000000     0        0 ${inode} 1 0000000000000000 100 0 0 10 0`,
    );
    files[`/proc/${pid}/comm`] = `${listener.comm}\n`;
    files[`/proc/${pid}/fd`] = ["3"];
    files[`/proc/${pid}/fd/3`] = `socket:[${inode}]`;
  });
  files["/proc/net/tcp"] = rows.tcp.join("\n");
  files["/proc/net/tcp6"] = rows.tcp6.join("\n");
  return walkFrom(files);
};

describe("identifyAnyPortHolder", () => {
  test.each<{
    readonly name: string;
    readonly bind: string;
    readonly listeners: ReadonlyArray<Listener>;
    readonly expected: string | undefined;
  }>([
    {
      name: "skips a listener on another IPv4 address",
      bind: "127.0.0.1",
      listeners: [{ address: "192.168.192.11", comm: "dnsmasq" }],
      expected: undefined,
    },
    {
      name: "names the exact-address listener behind a non-conflicting one",
      bind: "127.0.0.1",
      listeners: [
        { address: "192.168.192.11", comm: "dnsmasq" },
        { address: "127.0.0.1", comm: "caddy" },
      ],
      expected: "caddy",
    },
    {
      name: "names an IPv4 wildcard listener for a loopback bind",
      bind: "127.0.0.1",
      listeners: [{ address: "0.0.0.0", comm: "nginx" }],
      expected: "nginx",
    },
    {
      name: "names a dual-stack IPv6 wildcard listener for an IPv4 bind",
      bind: "127.0.0.1",
      listeners: [{ address: "::", comm: "httpd" }],
      expected: "httpd",
    },
    {
      name: "names a v4-mapped listener on the same IPv4 address",
      bind: "127.0.0.1",
      listeners: [{ address: "::ffff:127.0.0.1", comm: "node" }],
      expected: "node",
    },
    {
      name: "skips an IPv6 loopback listener for an IPv4 loopback bind",
      bind: "127.0.0.1",
      listeners: [{ address: "::1", comm: "node" }],
      expected: undefined,
    },
    {
      name: "names any IPv4 listener for an IPv4 wildcard bind",
      bind: "0.0.0.0",
      listeners: [{ address: "192.168.192.11", comm: "dnsmasq" }],
      expected: "dnsmasq",
    },
    {
      name: "skips an IPv6 listener for an IPv4 wildcard bind",
      bind: "0.0.0.0",
      listeners: [{ address: "fd00::5", comm: "node" }],
      expected: undefined,
    },
    {
      name: "names an IPv4 listener for a dual-stack IPv6 wildcard bind",
      bind: "::",
      listeners: [{ address: "192.168.192.11", comm: "dnsmasq" }],
      expected: "dnsmasq",
    },
    {
      name: "names the exact IPv6 listener for an IPv6 bind",
      bind: "::1",
      listeners: [
        { address: "fd00::5", comm: "node" },
        { address: "::1", comm: "caddy" },
      ],
      expected: "caddy",
    },
    {
      name: "skips an IPv4 wildcard listener for an IPv6 bind",
      bind: "::1",
      listeners: [{ address: "0.0.0.0", comm: "nginx" }],
      expected: undefined,
    },
    {
      name: "skips an established socket on the bound address",
      bind: "127.0.0.1",
      listeners: [{ address: "127.0.0.1", comm: "curl", state: "01" }],
      expected: undefined,
    },
    {
      name: "names nothing for a bind address that is not an IP literal",
      bind: "router.internal",
      listeners: [{ address: "0.0.0.0", comm: "nginx" }],
      expected: undefined,
    },
  ])("$name", async ({ bind, listeners, expected }) => {
    // Given: listeners on port 80 at the fixture addresses
    const walk = walkWithListeners(listeners);

    // When
    const holder = await identifyAnyPortHolder({ address: bind, port: 80 }, walk);

    // Then
    expect(holder?.comm).toBe(expected);
  });

  test("identifies nginx without skipping non-rootlessport comms", async () => {
    // Given: systemd plus nginx holding 0.0.0.0:80; occupancy walks every numeric pid
    const walk = walkFrom({
      "/proc/net/tcp": TCP_LISTEN_ANY_80_TABLE,
      "/proc": ["1", "self", "42"],
      "/proc/1/comm": "systemd",
      "/proc/1/fd": ["0"],
      "/proc/1/fd/0": "pipe:[1]",
      "/proc/42/comm": "nginx",
      "/proc/42/fd": ["0", "3"],
      "/proc/42/fd/0": "pipe:[2]",
      "/proc/42/fd/3": "socket:[808080]",
    });

    // When
    const holder = await identifyAnyPortHolder({ address: "127.0.0.1", port: 80 }, walk);

    // Then
    expect(holder).toEqual({ comm: "nginx", pid: 42 });
  });

  test("includes cmdline when present", async () => {
    // Given: nginx with a null-separated cmdline
    const walk = walkFrom({
      "/proc/net/tcp": TCP_LISTEN_ANY_80_TABLE,
      "/proc": ["42"],
      "/proc/42/comm": "nginx\n",
      "/proc/42/cmdline": "nginx\0-g\0daemon off;\0",
      "/proc/42/fd": ["3"],
      "/proc/42/fd/3": "socket:[808080]",
    });

    // When
    const holder = await identifyAnyPortHolder({ address: "127.0.0.1", port: 80 }, walk);

    // Then
    expect(holder).toEqual({ comm: "nginx", pid: 42, cmdline: "nginx -g daemon off; " });
  });

  test("returns undefined once the scan budget elapses", async () => {
    // Given: a clock that is already past the deadline after listing /proc
    let now = 0;
    const walk: ProcWalk = {
      now: () => now,
      names: async (path) => {
        if (path === "/proc") {
          now = 2;
          return ["42"];
        }
        return ["3"];
      },
      text: async (path) => {
        if (path === "/proc/net/tcp") {
          return TCP_LISTEN_ANY_80_TABLE;
        }
        return "nginx";
      },
      link: async () => "socket:[808080]",
    };

    // When
    const holder = await identifyAnyPortHolder({ address: "127.0.0.1", port: 80 }, walk, 1);

    // Then
    expect(holder).toBeUndefined();
  });
});

describe("classifyPreferredHostHolderKind", () => {
  test.each([
    {
      name: "other data root runtime is a live peer router",
      comm: "rootlessport",
      exe: "/other/lando/runtime/bin/rootlessport",
      thisBin: "/this/lando/runtime/bin",
      expected: "other-data-root-router",
    },
    {
      name: "this data root's runtime is a leftover",
      comm: "rootlessp",
      exe: "/this/lando/runtime/bin/rootlessport",
      thisBin: "/this/lando/runtime/bin",
      expected: "leftover-rootlessport",
    },
    {
      name: "missing executable stays a leftover",
      comm: "rootlessport",
      exe: undefined,
      thisBin: "/this/lando/runtime/bin",
      expected: "leftover-rootlessport",
    },
    {
      name: "ordinary host process is unclassified",
      comm: "nginx",
      exe: "/usr/sbin/nginx",
      thisBin: "/this/lando/runtime/bin",
      expected: undefined,
    },
  ])("$name", ({ comm, exe, thisBin, expected }) => {
    expect(classifyPreferredHostHolderKind({ comm, ...(exe === undefined ? {} : { exe }) }, thisBin)).toBe(
      expected,
    );
  });
});

describe("identifyAnyPortHolder exe isolation", () => {
  test("does not read /proc/<pid>/exe while scanning holders", async () => {
    let exeReads = 0;
    const base = walkFrom({
      "/proc/net/tcp": TCP_LISTEN_ANY_80_TABLE,
      "/proc": ["42"],
      "/proc/42/comm": "rootlessport\n",
      "/proc/42/fd": ["3"],
      "/proc/42/fd/3": "socket:[808080]",
      "/proc/42/exe": "/other/runtime/bin/rootlessport",
    });
    const walk: ProcWalk = {
      ...base,
      link: async (path) => {
        if (path === "/proc/42/exe") exeReads += 1;
        return base.link(path);
      },
    };

    expect(await identifyAnyPortHolder({ address: "127.0.0.1", port: 80 }, walk)).toEqual({
      comm: "rootlessport",
      pid: 42,
    });
    expect(exeReads).toBe(0);
  });
});
