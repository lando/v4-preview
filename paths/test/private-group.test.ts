import { describe, expect, test } from "bun:test";
import { type PrivateGroupHost, groupIsPrivateTo, privateGroupState } from "@lando/paths/private-group";

import { getentHost, group, localHost, passwd, unprovenHost } from "./private-group-host.ts";

describe("privateGroupState", () => {
  test("proves the user-private group Ubuntu and Debian create", () => {
    expect(privateGroupState(1000, 1000, localHost())).toBe("private");
    expect(privateGroupState(0, 0, localHost())).toBe("private");
  });

  test("accepts the owner listed as the group's only supplementary member", () => {
    expect(
      privateGroupState(1000, 1000, localHost(passwd, group.replace("ada:x:1000:", "ada:x:1000:ada"))),
    ).toBe("private");
  });

  test("proves a shared primary group is shared even with no supplementary members", () => {
    expect(privateGroupState(1002, 100, localHost())).toBe("shared");
  });

  test("proves a private-named group with another supplementary member is shared", () => {
    expect(
      privateGroupState(1000, 1000, localHost(passwd, group.replace("ada:x:1000:", "ada:x:1000:grace"))),
    ).toBe("shared");
  });

  test("proves a group another account claims as its primary group is shared", () => {
    const withPeer = `${passwd}\npeer:x:1003:1000:Peer:/home/peer:/bin/bash`;
    expect(privateGroupState(1000, 1000, localHost(withPeer))).toBe("shared");
  });

  test("proves a group that is not the owner's primary group is shared", () => {
    expect(privateGroupState(1000, 1001, localHost())).toBe("shared");
    expect(privateGroupState(1000, 4242, localHost())).toBe("shared");
  });

  test("leaves unknown accounts and malformed ids unproven", () => {
    expect(privateGroupState(4242, 4242, localHost())).toBe("unproven");
    expect(privateGroupState(-1, 1000, localHost())).toBe("unproven");
    expect(privateGroupState(1000, 0xffffffff, localHost())).toBe("unproven");
    expect(privateGroupState(1000.5, 1000, localHost())).toBe("unproven");
  });

  test("leaves an unavailable account database unproven", () => {
    const host: PrivateGroupHost = {
      exists: () => false,
      run: () => undefined,
      readPasswd: () => undefined,
      readGroup: () => group,
    };
    expect(privateGroupState(1000, 1000, host)).toBe("unproven");
  });

  test("answers through getent without reading local files", () => {
    const host = getentHost({
      "passwd 1000": "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
      group,
      passwd,
    });
    expect(privateGroupState(1000, 1000, host)).toBe("private");
  });

  test("leaves a getent that cannot answer unproven instead of falling back to local files", () => {
    const host = getentHost({ "passwd 1000": undefined, group });
    expect(privateGroupState(1000, 1000, host)).toBe("unproven");
  });

  test("leaves unavailable passwd enumeration unproven", () => {
    // sssd without enumeration answers single lookups but not a full listing, and a peer whose
    // primary group is ada's is invisible to the single lookups, so the proof cannot complete.
    const host = getentHost({
      "passwd 1000": "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
      group,
      passwd: undefined,
    });
    expect(privateGroupState(1000, 1000, host)).toBe("unproven");
  });

  test("leaves an empty or partial passwd listing unproven", () => {
    const empty = getentHost({
      "passwd 1000": "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
      group,
      passwd: "",
    });
    expect(privateGroupState(1000, 1000, empty)).toBe("unproven");
    const localOnly = getentHost({
      "passwd 1000": "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
      group,
      passwd: "root:x:0:0:root:/root:/bin/bash",
    });
    expect(privateGroupState(1000, 1000, localOnly)).toBe("unproven");
  });

  test("leaves macOS-like stub files without a getent unproven", () => {
    const macStub = localHost(
      "root:x:0:0:root:/root:/bin/bash\nnobody:x:65534:65534:Unprivileged:/var/empty:/usr/bin/false",
      "wheel:x:0:\nstaff:x:20:",
    );
    expect(privateGroupState(1000, 1000, macStub)).toBe("unproven");
  });

  test("leaves a missing group record unproven", () => {
    expect(privateGroupState(1000, 1000, localHost(passwd, "root:x:0:"))).toBe("unproven");
  });

  test("proves duplicate group entries for the same gid with another member or name are shared", () => {
    expect(privateGroupState(1000, 1000, localHost(passwd, `${group}\nada:x:1000:grace`))).toBe("shared");
    expect(privateGroupState(1000, 1000, localHost(passwd, `${group}\nshared:x:1000:`))).toBe("shared");
  });

  test("proves another account carrying the owner's name is shared", () => {
    const duplicate = `${passwd}\nada:x:1003:1003:Other Ada:/home/other:/bin/bash`;
    const withMember = group.replace("ada:x:1000:", "ada:x:1000:ada");
    expect(privateGroupState(1000, 1000, localHost(duplicate, withMember))).toBe("shared");
  });

  test("proves another account sharing the owner's uid is shared", () => {
    const duplicate = `${passwd}\nother:x:1000:1000:Other:/home/other:/bin/bash`;
    expect(privateGroupState(1000, 1000, localHost(duplicate))).toBe("shared");
  });

  test("proves duplicate group entries in the getent listing shared", () => {
    const host = getentHost({
      "passwd 1000": "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
      group: `${group}\nada:x:1000:grace`,
      passwd,
    });
    expect(privateGroupState(1000, 1000, host)).toBe("shared");
  });

  test("caches the answer per host", () => {
    let reads = 0;
    const host: PrivateGroupHost = {
      exists: () => false,
      run: () => undefined,
      readPasswd: () => {
        reads += 1;
        return passwd;
      },
      readGroup: () => group,
    };
    expect(privateGroupState(1000, 1000, host)).toBe("private");
    expect(privateGroupState(1000, 1000, host)).toBe("private");
    expect(reads).toBe(1);
  });

  test("short-circuits a failed keyed getent lookup without running listings", () => {
    const calls: Array<{ readonly key: string; readonly timeoutMs: number | undefined }> = [];
    const host: PrivateGroupHost = {
      exists: (path) => path === "/usr/bin/getent",
      run: (argv, timeoutMs) => {
        calls.push({ key: argv.slice(1).join(" "), timeoutMs });
        return undefined;
      },
      readPasswd: () => {
        throw new Error("a failing getent must not fall back to local files");
      },
      readGroup: () => {
        throw new Error("a failing getent must not fall back to local files");
      },
    };
    expect(privateGroupState(1000, 1000, host)).toBe("unproven");
    expect(calls.map(({ key }) => key)).toEqual(["passwd 1000"]);
    expect(calls.every(({ timeoutMs }) => timeoutMs !== undefined && timeoutMs > 0)).toBe(true);
  });

  test("bounds the whole proof's injected timeout budget across keyed lookup and listings", () => {
    const originalPerformanceNow = performance.now;
    const originalDateNow = Date.now;
    let perfNow = 0;
    let dateNow = 1_000_000;
    performance.now = () => perfNow;
    Date.now = () => dateNow;
    try {
      const calls: Array<{ readonly key: string; readonly timeoutMs: number | undefined }> = [];
      const host: PrivateGroupHost = {
        exists: (path) => path === "/usr/bin/getent",
        run: (argv, timeoutMs) => {
          const key = argv.slice(1).join(" ");
          calls.push({ key, timeoutMs });
          perfNow += timeoutMs ?? 0;
          dateNow += timeoutMs ?? 0;
          if (key === "passwd 1000") return "ada:x:1000:1000:Ada:/home/ada:/bin/bash";
          if (key === "group") return group;
          return undefined;
        },
        readPasswd: () => {
          throw new Error("a failing getent must not fall back to local files");
        },
        readGroup: () => {
          throw new Error("a failing getent must not fall back to local files");
        },
      };
      expect(privateGroupState(1000, 1000, host)).toBe("unproven");
      expect(calls.map(({ key }) => key)).toEqual(["passwd 1000", "group", "passwd"]);
      const totalTimeout = calls.reduce((total, { timeoutMs }) => total + (timeoutMs ?? 0), 0);
      expect(totalTimeout).toBeLessThanOrEqual(2_000);
    } finally {
      performance.now = originalPerformanceNow;
      Date.now = originalDateNow;
    }
  });

  test("caches keyed lookups and listings per host so an ancestor walk does not repeat them", () => {
    const calls: string[] = [];
    const host: PrivateGroupHost = {
      exists: (path) => path === "/usr/bin/getent",
      run: (argv) => {
        const key = argv.slice(1).join(" ");
        calls.push(key);
        if (key === "passwd 1000") return "ada:x:1000:1000:Ada:/home/ada:/bin/bash";
        if (key === "group") return group;
        if (key === "passwd") return passwd;
        return undefined;
      },
      readPasswd: () => {
        throw new Error("getent host must not read local files");
      },
      readGroup: () => {
        throw new Error("getent host must not read local files");
      },
    };
    expect(privateGroupState(1000, 1000, host)).toBe("private");
    expect(privateGroupState(1000, 1001, host)).toBe("shared");
    expect(calls).toEqual(["passwd 1000", "group", "passwd"]);
  });

  test("expires a positive verdict with its oldest cached evidence", () => {
    const originalNow = Date.now;
    let now = 0;
    Date.now = () => now;
    let calls = 0;
    const host: PrivateGroupHost = {
      exists: (path) => path === "/usr/bin/getent",
      run: (argv) => {
        calls += 1;
        const key = argv.slice(1).join(" ");
        if (key === "passwd 1000") return "ada:x:1000:1000:Ada:/home/ada:/bin/bash";
        if (key === "group") return group;
        if (key === "passwd") return passwd;
        return undefined;
      },
      readPasswd: () => {
        throw new Error("getent host must not read local files");
      },
      readGroup: () => {
        throw new Error("getent host must not read local files");
      },
    };
    try {
      // Prime every evidence lookup through another group's verdict at t=0.
      expect(privateGroupState(1000, 1001, host)).toBe("shared");
      expect(calls).toBe(3);
      now = 30_000;
      // This positive verdict reuses evidence read at t=0, so it expires at t=60s.
      expect(privateGroupState(1000, 1000, host)).toBe("private");
      expect(calls).toBe(3);
      now = 59_999;
      expect(privateGroupState(1000, 1000, host)).toBe("private");
      expect(calls).toBe(3);
      now = 60_000;
      expect(privateGroupState(1000, 1000, host)).toBe("private");
      expect(calls).toBe(6);
    } finally {
      Date.now = originalNow;
    }
  });

  test("charges elapsed time rather than the granted timeout so a slow listing within budget still proves", () => {
    const originalPerformanceNow = performance.now;
    const originalDateNow = Date.now;
    let perfNow = 0;
    const dateNow = 1_000_000;
    performance.now = () => perfNow;
    Date.now = () => dateNow;
    try {
      const host: PrivateGroupHost = {
        exists: (path) => path === "/usr/bin/getent",
        run: (argv, timeoutMs) => {
          const key = argv.slice(1).join(" ");
          if (key === "passwd 1000") return "ada:x:1000:1000:Ada:/home/ada:/bin/bash";
          if (key === "group") {
            if (timeoutMs === undefined || timeoutMs < 750) return undefined;
            perfNow += 750;
            return group;
          }
          if (key === "passwd") {
            if (timeoutMs === undefined || timeoutMs < 300) return undefined;
            perfNow += 300;
            return passwd;
          }
          return undefined;
        },
        readPasswd: () => {
          throw new Error("getent host must not read local files");
        },
        readGroup: () => {
          throw new Error("getent host must not read local files");
        },
      };
      expect(privateGroupState(1000, 1000, host)).toBe("private");
    } finally {
      performance.now = originalPerformanceNow;
      Date.now = originalDateNow;
    }
  });

  test("keeps the wall-clock deadline when host calls consume wall time", () => {
    const originalPerformanceNow = performance.now;
    const originalDateNow = Date.now;
    const perfNow = 0;
    let dateNow = 1_000_000;
    performance.now = () => perfNow;
    Date.now = () => dateNow;
    const grants: Array<number | undefined> = [];
    try {
      const host: PrivateGroupHost = {
        exists: (path) => path === "/usr/bin/getent",
        run: (argv, timeoutMs) => {
          grants.push(timeoutMs);
          const key = argv.slice(1).join(" ");
          dateNow += 1_500;
          if (key === "passwd 1000") return "ada:x:1000:1000:Ada:/home/ada:/bin/bash";
          return undefined;
        },
        readPasswd: () => {
          throw new Error("getent host must not read local files");
        },
        readGroup: () => {
          throw new Error("getent host must not read local files");
        },
      };
      expect(privateGroupState(1000, 1000, host)).toBe("unproven");
      expect(grants[0]).toBe(1_000);
      expect(grants[1]).toBe(500);
    } finally {
      performance.now = originalPerformanceNow;
      Date.now = originalDateNow;
    }
  });

  test("groupIsPrivateTo is true only for a private proof", () => {
    expect(groupIsPrivateTo(1000, 1000, localHost())).toBe(true);
    expect(groupIsPrivateTo(1002, 100, localHost())).toBe(false);
    expect(groupIsPrivateTo(1000, 1000, unprovenHost())).toBe(false);
  });
});
