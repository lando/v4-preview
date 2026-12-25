import { describe, expect, test } from "bun:test";
import { landoInvocationPrefix, readStandaloneExecutable } from "../../src/cli/lando-invocation-prefix.ts";

describe("readStandaloneExecutable", () => {
  test("returns the boolean property when present", () => {
    expect(readStandaloneExecutable({ isStandaloneExecutable: true })).toBe(true);
    expect(readStandaloneExecutable({ isStandaloneExecutable: false })).toBe(false);
  });

  test("returns undefined when the property is missing", () => {
    expect(readStandaloneExecutable({})).toBeUndefined();
    expect(readStandaloneExecutable({ isStandaloneExecutable: "yes" })).toBeUndefined();
  });
});

describe("landoInvocationPrefix", () => {
  test("source prefix is [execPath, entry]", () => {
    expect(
      landoInvocationPrefix("/bun", ["/bun", "/repo/core/src/cli/index.ts", "init"], { standalone: false }),
    ).toEqual(["/bun", "/repo/core/src/cli/index.ts"]);
  });

  test("compiled/standalone prefix is [execPath]", () => {
    expect(
      landoInvocationPrefix("/usr/bin/lando", ["/usr/bin/lando", "/repo/core/src/cli/index.ts", "init"], {
        standalone: true,
      }),
    ).toEqual(["/usr/bin/lando"]);
  });

  test("compiled path does not require $bunfs once the standalone API is true", () => {
    expect(
      landoInvocationPrefix("/usr/bin/lando", ["/usr/bin/lando", "/not-bunfs/entry"], { standalone: true }),
    ).toEqual(["/usr/bin/lando"]);
  });

  test("falls back to $bunfs when the standalone property is missing", () => {
    expect(
      landoInvocationPrefix("/usr/bin/lando", ["/usr/bin/lando", "/$bunfs/root/lando", "init"], {
        standalone: undefined,
      }),
    ).toEqual(["/usr/bin/lando"]);
  });

  test("standalone undefined with a normal entry is [execPath, entry]", () => {
    expect(
      landoInvocationPrefix("/bun", ["/bun", "/repo/core/src/cli/index.ts", "init"], {
        standalone: undefined,
      }),
    ).toEqual(["/bun", "/repo/core/src/cli/index.ts"]);
  });

  test("missing entry uses execPath only", () => {
    expect(landoInvocationPrefix("/usr/bin/lando", ["/usr/bin/lando"], { standalone: false })).toEqual([
      "/usr/bin/lando",
    ]);
  });
});
