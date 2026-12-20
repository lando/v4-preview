import { describe, expect, test } from "bun:test";
import {
  type PrivateGroupHost,
  groupIsPrivateTo,
  writeAccessIsPrivate,
} from "../../src/host/private-group.ts";

const passwd = [
  "root:x:0:0:root:/root:/bin/bash",
  "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
  "grace:x:1001:1001:Grace:/home/grace:/bin/bash",
  "shared:x:1002:100:Shared:/home/shared:/bin/bash",
].join("\n");
const group = ["root:x:0:", "ada:x:1000:", "grace:x:1001:", "users:x:100:"].join("\n");

/** A host whose account database is exactly these local files; no `getent` exists. */
const localHost = (passwdText = passwd, groupText = group): PrivateGroupHost => ({
  exists: () => false,
  run: () => undefined,
  readPasswd: () => passwdText,
  readGroup: () => groupText,
});

/** A host answering through `getent`, keyed by the argv after the binary. */
const getentHost = (answers: Readonly<Record<string, string | undefined>>): PrivateGroupHost => ({
  exists: (path) => path === "/usr/bin/getent",
  run: (argv) => answers[argv.slice(1).join(" ")],
  readPasswd: () => {
    throw new Error("local files must not second-guess getent");
  },
  readGroup: () => {
    throw new Error("local files must not second-guess getent");
  },
});

describe("groupIsPrivateTo", () => {
  test("accepts the user-private group Ubuntu and Debian create", () => {
    expect(groupIsPrivateTo(1000, 1000, localHost())).toBe(true);
    expect(groupIsPrivateTo(0, 0, localHost())).toBe(true);
  });

  test("accepts the owner listed as the group's only supplementary member", () => {
    expect(
      groupIsPrivateTo(1000, 1000, localHost(passwd, group.replace("ada:x:1000:", "ada:x:1000:ada"))),
    ).toBe(true);
  });

  test("rejects a shared primary group even with no supplementary members", () => {
    expect(groupIsPrivateTo(1002, 100, localHost())).toBe(false);
  });

  test("rejects a private-named group with another supplementary member", () => {
    expect(
      groupIsPrivateTo(1000, 1000, localHost(passwd, group.replace("ada:x:1000:", "ada:x:1000:grace"))),
    ).toBe(false);
  });

  test("rejects when another account claims the group as its primary group", () => {
    const withPeer = `${passwd}\npeer:x:1003:1000:Peer:/home/peer:/bin/bash`;
    expect(groupIsPrivateTo(1000, 1000, localHost(withPeer))).toBe(false);
  });

  test("rejects a group that is not the owner's primary group", () => {
    expect(groupIsPrivateTo(1000, 1001, localHost())).toBe(false);
    expect(groupIsPrivateTo(1000, 4242, localHost())).toBe(false);
  });

  test("rejects unknown accounts and malformed ids", () => {
    expect(groupIsPrivateTo(4242, 4242, localHost())).toBe(false);
    expect(groupIsPrivateTo(-1, 1000, localHost())).toBe(false);
    expect(groupIsPrivateTo(1000, 0xffffffff, localHost())).toBe(false);
    expect(groupIsPrivateTo(1000.5, 1000, localHost())).toBe(false);
  });

  test("fails closed when the account database cannot answer", () => {
    const host: PrivateGroupHost = {
      exists: () => false,
      run: () => undefined,
      readPasswd: () => undefined,
      readGroup: () => group,
    };
    expect(groupIsPrivateTo(1000, 1000, host)).toBe(false);
  });

  test("answers through getent without reading local files", () => {
    const host = getentHost({
      "passwd 1000": "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
      group,
      passwd,
    });
    expect(groupIsPrivateTo(1000, 1000, host)).toBe(true);
  });

  test("a getent that cannot answer fails closed instead of falling back to local files", () => {
    const host = getentHost({ "passwd 1000": undefined, group });
    expect(groupIsPrivateTo(1000, 1000, host)).toBe(false);
  });

  test("unavailable passwd enumeration fails closed", () => {
    // sssd without enumeration answers single lookups but not a full listing, and a peer whose
    // primary group is ada's is invisible to the single lookups, so the proof cannot complete.
    const host = getentHost({
      "passwd 1000": "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
      group,
      passwd: undefined,
    });
    expect(groupIsPrivateTo(1000, 1000, host)).toBe(false);
  });

  test("rejects a duplicate group entry for the same gid with another member", () => {
    expect(groupIsPrivateTo(1000, 1000, localHost(passwd, `${group}\nada:x:1000:grace`))).toBe(false);
    expect(groupIsPrivateTo(1000, 1000, localHost(passwd, `${group}\nshared:x:1000:`))).toBe(false);
  });

  test("rejects another account carrying the owner's name", () => {
    const duplicate = `${passwd}\nada:x:1003:1003:Other Ada:/home/other:/bin/bash`;
    const withMember = group.replace("ada:x:1000:", "ada:x:1000:ada");
    expect(groupIsPrivateTo(1000, 1000, localHost(duplicate, withMember))).toBe(false);
  });

  test("an empty or partial passwd listing fails closed", () => {
    const empty = getentHost({
      "passwd 1000": "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
      group,
      passwd: "",
    });
    expect(groupIsPrivateTo(1000, 1000, empty)).toBe(false);
    const localOnly = getentHost({
      "passwd 1000": "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
      group,
      passwd: "root:x:0:0:root:/root:/bin/bash",
    });
    expect(groupIsPrivateTo(1000, 1000, localOnly)).toBe(false);
  });

  test("duplicate group entries in the getent listing are vetoed", () => {
    const host = getentHost({
      "passwd 1000": "ada:x:1000:1000:Ada:/home/ada:/bin/bash",
      group: `${group}\nada:x:1000:grace`,
      passwd,
    });
    expect(groupIsPrivateTo(1000, 1000, host)).toBe(false);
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
    expect(groupIsPrivateTo(1000, 1000, host)).toBe(true);
    expect(groupIsPrivateTo(1000, 1000, host)).toBe(true);
    expect(reads).toBe(1);
  });
});

describe("writeAccessIsPrivate", () => {
  test("accepts owner-only write without consulting the account database", () => {
    const host: PrivateGroupHost = {
      exists: () => {
        throw new Error("must not consult");
      },
      run: () => undefined,
      readPasswd: () => undefined,
      readGroup: () => undefined,
    };
    expect(writeAccessIsPrivate(0o755, 1002, 100, host)).toBe(true);
    expect(writeAccessIsPrivate(0o644n, 1002, 100n, host)).toBe(true);
  });

  test("accepts group-write only through the owner's private group", () => {
    expect(writeAccessIsPrivate(0o775, 1000, 1000, localHost())).toBe(true);
    expect(writeAccessIsPrivate(0o664, 1000, 1000, localHost())).toBe(true);
    expect(writeAccessIsPrivate(0o775, 1002, 100, localHost())).toBe(false);
    expect(writeAccessIsPrivate(0o775, 1000, 1001, localHost())).toBe(false);
  });

  test("fails closed on a fractional mode instead of throwing", () => {
    expect(writeAccessIsPrivate(0o775 + 0.5, 1000, 1000, localHost())).toBe(false);
  });

  test("never accepts world-write", () => {
    expect(writeAccessIsPrivate(0o777, 1000, 1000, localHost())).toBe(false);
    expect(writeAccessIsPrivate(0o666, 1000, 1000, localHost())).toBe(false);
    expect(writeAccessIsPrivate(0o1777, 1000, 1000, localHost())).toBe(false);
  });
});
