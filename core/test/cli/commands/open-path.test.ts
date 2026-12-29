import { describe, expect, test } from "bun:test";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { compiledCommandInputFromArgv } from "../../../src/cli/command-input.ts";
import { openSpec } from "../../../src/cli/command-specs/app-lifecycle.ts";
import { openOptionsFromInput } from "../../../src/cli/commands/open.ts";
import {
  joinOpenUrlPath,
  validateOpenPath,
  validateOpenSelection,
} from "../../../src/cli/commands/open-input.ts";

const CANARY = "path-canary-s3cr3t";

const rejectedPaths = [
  ["empty", ""],
  ["missing slash", `noleading/${CANARY}`],
  ["protocol-relative", `//evil.example/${CANARY}`],
  ["triple slash", "///evil.example"],
  ["backslash host", `/\\evil.example/${CANARY}`],
  ["backslash segment", `/foo\\bar/${CANARY}`],
  ["dot segment", "/."],
  ["parent segment", "/.."],
  ["nested parent", `/foo/../${CANARY}`],
  ["trailing dot segment", "/foo/."],
  ["percent-encoded dot", "/%2e"],
  ["percent-encoded upper dot", "/%2E"],
  ["percent-encoded parent", "/%2e%2e"],
  ["mixed percent parent", "/%2e%2E"],
  ["nested percent parent", `/foo/%2e%2e/${CANARY}`],
  ["semicolon parent", `/..;x/${CANARY}`],
  ["semicolon parent empty param", "/..;/admin"],
  ["encoded semicolon parent", `/%2e%2e;x/${CANARY}`],
  ["semicolon dot", "/.;x"],
  ["trailing semicolon parent", "/..;"],
  ["uppercase encoded semicolon parent", "/%2E;x"],
  ["backslash with malformed percent", "/%5c%zz"],
  ["encoded NUL", "/%00"],
  ["control character", "/foo\nbar"],
  ["NUL in path", "/foo\0bar"],
  ["scheme without slash", `https://user:${CANARY}@evil.example`],
] as const;

const validJoins = [
  ["root prefix", "https://web.test", "/user/login", "https://web.test/user/login"],
  ["root slash prefix", "https://web.test/", "/user/login", "https://web.test/user/login"],
  ["docs prefix", "https://web.test/docs", "/user/login", "https://web.test/docs/user/login"],
  ["docs slash prefix", "https://web.test/docs/", "/user/login", "https://web.test/docs/user/login"],
  ["requested trailing slash", "https://web.test/docs", "/user/login/", "https://web.test/docs/user/login/"],
  ["query", "https://web.test/docs", "/?a=1", "https://web.test/docs/?a=1"],
  ["hash inbox", "https://mail.test", "/#/inbox", "https://mail.test/#/inbox"],
  ["encoded space", "https://web.test", "/foo%20bar", "https://web.test/foo%20bar"],
  ["colon after slash", "https://web.test", "/foo:bar", "https://web.test/foo:bar"],
  ["matrix param", "https://web.test/docs", "/item;x=1", "https://web.test/docs/item;x=1"],
  ["root path", "https://web.test/docs", "/", "https://web.test/docs/"],
  ["nondefault port", "https://web.test:8443/docs", "/user/login", "https://web.test:8443/docs/user/login"],
  ["direct port", "http://localhost:49152", "/user/login", "http://localhost:49152/user/login"],
] as const;

describe("joinOpenUrlPath", () => {
  test.each([...validJoins])("joins %s", (_label, base, path, expected) => {
    expect(joinOpenUrlPath(base, path)).toBe(expected);
  });

  test("does not use URL(path, base) which would drop a prefix", () => {
    expect(new URL("/user/login", "https://web.test/docs").href).toBe("https://web.test/user/login");
    expect(joinOpenUrlPath("https://web.test/docs", "/user/login")).toBe("https://web.test/docs/user/login");
  });
});

describe("validateOpenPath", () => {
  test.each([
    "/",
    "/user/login",
    "/user/login/",
    "/?a=1",
    "/#/inbox",
    "/foo%20bar",
    "/foo:bar",
    "/:",
    "/item;x=1",
    "/item;x=1?a=1",
    "/#/..;x",
    "/?a=..;x",
    "/%2f",
    "/%zz",
    "/foo;bar",
  ])("accepts %j", (path) => {
    expect(validateOpenPath(path)).toBeUndefined();
  });

  test.each([...rejectedPaths])("rejects %s without echoing the value", (_label, path) => {
    const error = validateOpenPath(path);
    expect(error).toBeInstanceOf(CommandInputValidationError);
    expect(error).toMatchObject({
      target: "app:open",
      field: "path",
      kind: "flag",
      reason: "invalid",
    });
    const serialized = JSON.stringify(error);
    expect(serialized).not.toContain(CANARY);
    if (path !== "") expect(serialized).not.toContain(path);
  });
});

describe("validateOpenSelection and openSpec.validateInput", () => {
  test("maps --path from input", () => {
    expect(openOptionsFromInput({ flags: { path: "/user/login" } }).path).toBe("/user/login");
    expect(openOptionsFromInput({ flags: { print: true } }).path).toBeUndefined();
  });

  test("hostname conflicts stay unchanged when --path is valid", () => {
    expect(validateOpenSelection({ hostname: "docs.x", service: "web", path: "/user/login" })).toMatchObject({
      field: "service",
      kind: "flag",
      reason: "conflict",
    });
    expect(validateOpenSelection({ hostname: "docs.x", all: true, path: "/user/login" })).toMatchObject({
      field: "all",
      kind: "flag",
      reason: "conflict",
    });
  });

  test.each([...rejectedPaths.filter(([, path]) => path !== "")])(
    "validateInput rejects %s from argv before bootstrap",
    (_label, path) => {
      const input = compiledCommandInputFromArgv("app:open", ["--path", path, "--print", "--format=json"]);
      const error = openSpec.validateInput?.(input);
      expect(error).toBeInstanceOf(CommandInputValidationError);
      expect(error).toMatchObject({ target: "app:open", field: "path", reason: "invalid" });
      expect(JSON.stringify(error)).not.toContain(CANARY);
      if (path !== "") expect(JSON.stringify(error)).not.toContain(path);
    },
  );

  test("validateInput accepts a hostname with --path", () => {
    const input = compiledCommandInputFromArgv("app:open", [
      "docs.app.lndo.site",
      "--path",
      "/user/login",
      "--print",
    ]);
    expect(openSpec.validateInput?.(input)).toBeUndefined();
    expect(openOptionsFromInput(input)).toMatchObject({
      hostname: "docs.app.lndo.site",
      path: "/user/login",
      print: true,
    });
  });
});
