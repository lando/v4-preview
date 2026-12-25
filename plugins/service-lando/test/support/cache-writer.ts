import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";

// Both launchers must agree on the host writer, including padding in Linux uid_map.
export const hostUidMap = fs.existsSync("/proc/self/uid_map")
  ? fs.readFileSync("/proc/self/uid_map", "utf8")
  : "";
const uid = process.geteuid?.() ?? 0;
const key = `${uid}-${sha256Hex(hostUidMap.trim().replace(/\s+/gu, " ")).slice(0, 12)}`;

export const cacheWriterCases = (
  manager: "npm" | "Composer",
  root: () => string,
  run: () => { readonly cache: string | undefined; readonly stderr: string },
) => {
  const writer = () => join(root(), key);
  const destination = () => (manager === "npm" ? join(writer(), "npm") : writer());
  const expectFallback = () => {
    const { cache, stderr } = run();
    expect(cache).toBeUndefined();
    expect(stderr).toStartWith(`lando: ${manager} `);
    expect(stderr).toContain(destination());
    expect(stderr).toContain("default");
    expect(stderr).not.toContain("purge");
    expect(stderr.split("\n")).toEqual([expect.any(String), ""]);
  };

  test("uses the effective uid and normalized namespace map as the writer key", () => {
    expect(run()).toEqual({ cache: destination(), stderr: "" });
    expect(fs.readdirSync(root())).toEqual([key]);
  });

  test("leaves a non-directory at the writer path intact and uses the default", () => {
    fs.writeFileSync(writer(), "existing");
    expectFallback();
    expect(fs.readFileSync(writer(), "utf8")).toBe("existing");
    expect(fs.readdirSync(root())).toEqual([key]);
  });

  test.each([0o600, 0o555, 0o770, 0o707])("leaves unsafe writer mode %i and contents intact", (mode) => {
    fs.mkdirSync(writer());
    fs.chmodSync(writer(), mode);
    try {
      expectFallback();
      expect(fs.statSync(writer()).mode & 0o777).toBe(mode);
    } finally {
      fs.chmodSync(writer(), 0o700);
    }
    expect(fs.readdirSync(writer())).toEqual([]);
    expect(fs.readdirSync(root())).toEqual([key]);
  });

  test.skipIf(uid === 0)("does not repair or populate an unwritable legacy cache root", () => {
    const legacy = join(root(), "legacy");
    fs.writeFileSync(legacy, "existing");
    fs.chmodSync(root(), 0o555);
    expectFallback();
    expect(fs.statSync(root()).mode & 0o7777).toBe(0o555);
    expect(fs.readdirSync(root())).toEqual(["legacy"]);
    expect(fs.readFileSync(legacy, "utf8")).toBe("existing");
  });
};
