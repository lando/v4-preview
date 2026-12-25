import { describe, expect, test } from "bun:test";

import type { ProcWalk } from "../src/leftover-proxy-ports-linux.ts";
import {
  classifyRootlessportOrigin,
  commLooksLikeRootlessport,
  identifyLoopbackHolder,
  normalizeProcExe,
  runtimeBinDirOfExe,
  runtimeDataRootOf,
} from "../src/leftover-proxy-ports-linux.ts";

const TCP_HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

describe("identifyLoopbackHolder", () => {
  const rootlessportHolding = (table: string): ProcWalk =>
    walkFrom({
      "/proc/net/tcp": table,
      "/proc": ["2"],
      "/proc/2/comm": "rootlessport",
      "/proc/2/fd": ["3"],
      "/proc/2/fd/3": "socket:[424242]",
    });

  test.each([
    { name: "names a rootlessport listening on 127.0.0.1", local: "0100007F", expected: "rootlessport" },
    { name: "names a rootlessport listening on 0.0.0.0", local: "00000000", expected: "rootlessport" },
    { name: "skips a rootlessport listening on another address", local: "0BC0A8C0", expected: undefined },
  ])("$name", async ({ local, expected }) => {
    // Given: /proc/net/tcp with <local>:38080 listening (38080 = 0x94C0)
    const walk = rootlessportHolding(
      [
        TCP_HEADER,
        `   0: ${local}:94C0 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 424242 1 0000000000000000 100 0 0 10 0`,
      ].join("\n"),
    );

    // When
    const holder = await identifyLoopbackHolder(38080, walk);

    // Then
    expect(holder?.comm).toBe(expected);
  });

  test("ignores established rows", async () => {
    // Given: only an established 127.0.0.1:38080 row
    const walk = rootlessportHolding(
      [
        TCP_HEADER,
        "   0: 0100007F:94C0 0100007F:1234 01 00000000:00000000 00:00000000 00000000     0        0 424242 1 0000000000000000 100 0 0 10 0",
      ].join("\n"),
    );

    // When / Then
    expect(await identifyLoopbackHolder(38080, walk)).toBeUndefined();
  });
});

describe("commLooksLikeRootlessport", () => {
  test("matches full and truncated comm names", () => {
    expect(commLooksLikeRootlessport("rootlessport")).toBe(true);
    expect(commLooksLikeRootlessport("rootlessp")).toBe(true);
    expect(commLooksLikeRootlessport("nginx")).toBe(false);
  });
});

describe("runtimeBinDirOfExe / classifyRootlessportOrigin", () => {
  test("extracts runtime/bin from a rootlessport exe path", () => {
    expect(runtimeBinDirOfExe("/home/a/.local/share/lando-b/runtime/bin/rootlessport")).toBe(
      "/home/a/.local/share/lando-b/runtime/bin",
    );
    expect(runtimeBinDirOfExe("/other/runtime/bin/rootlessport (deleted)")).toBe("/other/runtime/bin");
    expect(runtimeBinDirOfExe("/usr/bin/rootlessport")).toBeUndefined();
  });

  test("strips the kernel deleted suffix from exe", () => {
    expect(normalizeProcExe("/x/runtime/bin/rootlessport (deleted)")).toBe("/x/runtime/bin/rootlessport");
  });

  test("classifies exe under this runtimeBinDir as this-runtime", () => {
    const thisBin = "/data/this/runtime/bin";
    expect(classifyRootlessportOrigin(`${thisBin}/rootlessport`, thisBin)).toBe("this-runtime");
  });

  test("classifies exe under a different runtime/bin as other-data-root", () => {
    const thisBin = "/data/this/runtime/bin";
    const other = "/data/other/runtime/bin/rootlessport";
    expect(classifyRootlessportOrigin(other, thisBin)).toBe("other-data-root");
  });

  test("derives the owner data root and recognizes this root's runtime bin", () => {
    expect(runtimeDataRootOf("/data/other/runtime/bin", "/data/this/runtime/bin", "/data/this")).toBe(
      "/data/other",
    );
    expect(runtimeDataRootOf("/data/this/runtime/bin", "/data/this/runtime/bin", "/data/this")).toBe(
      "/data/this",
    );
    expect(runtimeDataRootOf("/usr/bin", undefined, undefined)).toBeUndefined();
  });

  test("classifies missing exe or non-runtime paths as unknown", () => {
    expect(classifyRootlessportOrigin(undefined, "/data/this/runtime/bin")).toBe("unknown");
    expect(classifyRootlessportOrigin("/usr/bin/rootlessport", "/data/this/runtime/bin")).toBe("unknown");
    expect(classifyRootlessportOrigin("/data/other/runtime/bin/rootlessport", undefined)).toBe(
      "other-data-root",
    );
  });
});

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

/** `/proc/net/tcp` with one `LISTEN` row on loopback port 38080 (0x94C0) at `inode`. */
const loopback38080Table = (inode: number | string): string =>
  [
    TCP_HEADER,
    `   0: 0100007F:94C0 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 ${inode} 1 0000000000000000 100 0 0 10 0`,
  ].join("\n");

describe("identifyLoopbackHolder pid scan", () => {
  test("walks fds only for rootlessport-shaped comms and captures exe", async () => {
    // Given: hundreds of foreign pids plus one leftover holder
    const files: Record<string, string | ReadonlyArray<string>> = {
      "/proc/net/tcp": loopback38080Table(424242),
      "/proc": ["1", "self", "2"],
      "/proc/1/comm": "systemd",
      "/proc/2/comm": "rootlessport",
      "/proc/2/fd": ["0", "3"],
      "/proc/2/fd/0": "pipe:[1]",
      "/proc/2/fd/3": "socket:[424242]",
      "/proc/2/exe": "/data/this/runtime/bin/rootlessport",
    };
    let fdWalks = 0;
    const walk = walkFrom(files);
    const counted: ProcWalk = {
      ...walk,
      names: async (path) => {
        if (path.endsWith("/fd")) fdWalks += 1;
        return walk.names(path);
      },
    };

    // When
    const holder = await identifyLoopbackHolder(38080, counted);

    // Then
    expect(holder).toEqual({
      comm: "rootlessport",
      pid: 2,
      exe: "/data/this/runtime/bin/rootlessport",
    });
    expect(fdWalks).toBe(1);
  });

  test("identifies an early leftover before later pids exhaust the budget", async () => {
    // Given: leftover is the first numeric pid; later comm reads would miss the deadline
    let now = 0;
    const walk: ProcWalk = {
      now: () => now,
      names: async (path) => (path === "/proc" ? ["2", "3"] : ["3"]),
      text: async (path) => {
        if (path === "/proc/net/tcp") return loopback38080Table(424242);
        if (path === "/proc/net/tcp6") return TCP_HEADER;
        if (path === "/proc/2/comm") return "rootlessport";
        now = 2;
        return "nginx";
      },
      link: async (path) => {
        if (path === "/proc/2/exe") return "/data/this/runtime/bin/rootlessport";
        return "socket:[424242]";
      },
    };

    // When
    const holder = await identifyLoopbackHolder(38080, walk, 1);

    // Then
    expect(holder?.comm).toBe("rootlessport");
    expect(holder?.exe).toBe("/data/this/runtime/bin/rootlessport");
  });

  test("returns undefined once the comm-scan budget elapses", async () => {
    // Given: a clock that is already past the deadline after listing /proc
    let now = 0;
    const walk: ProcWalk = {
      now: () => now,
      names: async (path) => {
        if (path === "/proc") {
          now = 2;
          return ["2"];
        }
        return ["3"];
      },
      text: async (path) => {
        if (path === "/proc/net/tcp") return loopback38080Table(424242);
        return path === "/proc/net/tcp6" ? TCP_HEADER : "rootlessport";
      },
      link: async () => "socket:[424242]",
    };

    // When
    const holder = await identifyLoopbackHolder(38080, walk, 1);

    // Then
    expect(holder).toBeUndefined();
  });
});
