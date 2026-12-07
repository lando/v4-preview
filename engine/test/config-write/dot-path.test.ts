import { expect, test } from "bun:test";
import { Result } from "effect";
import { getAtPath, setAtPath, unsetAtPath } from "../../src/config-write/dot-path.ts";
import { parseConfigPath, resolveConfigPath, resolveSetPath } from "../../src/config-write/write-core.ts";

test.each([
  ["services.web.type", ["services", "web", "type"]],
  ["tooling.test.cmds[0]", ["tooling", "test", "cmds", 0]],
  ["tooling.2fa.cmd", ["tooling", "2fa", "cmd"]],
  ["settings.key with spaces", ["settings", "key with spaces"]],
  ["tooling.ns:task", ["tooling", "ns:task"]],
  ["tooling.a/b", ["tooling", "a/b"]],
  ["tooling.@scope/pkg", ["tooling", "@scope/pkg"]],
  ["environment.APP_ENV", ["environment", "APP_ENV"]],
  ["[0]", [0]],
  ["list.[01]", ["list", 1]],
] as const)("preserves the bare selector %s", (selector, expected) => {
  expect(parseConfigPath(selector, "/app/.lando.yml")).toEqual(Result.succeed([...expected]));
});

test.each([
  ['map["0"]', "key"],
  ["map.0", "key"],
  ["map[0]", undefined],
  ["list[0]", "index"],
  ["list.0", "index"],
  ["list.00", undefined],
  ["list.9007199254740992", undefined],
  ['list["0"]', undefined],
])("reads numeric segment %s according to its spelling and container", (selector, expected) => {
  expect(getAtPath({ map: { "0": "key" }, list: ["index"] }, selector)).toBe(expected);
});

test("a bare numeric segment edits an existing list item on set and unset", () => {
  const tree = { tooling: { test: { cmds: ["first", "second"] } } };
  expect(setAtPath(tree, "tooling.test.cmds.0", "changed")).toEqual({
    tooling: { test: { cmds: ["changed", "second"] } },
  });
  expect(unsetAtPath(tree, "tooling.test.cmds.0")).toEqual({
    next: { tooling: { test: { cmds: ["second"] } } },
    changed: true,
  });
});

test.each([
  ['tooling.test.cmds["0"]', "`tooling.test.cmds` is a list"],
  ["tooling.test.cmds.first", "`tooling.test.cmds` is a list"],
])("refuses %s instead of reshaping the list", (selector, message) => {
  const tree = { tooling: { test: { cmds: ["first", "second"] } } };
  const resolved = resolveConfigPath(tree, selector, "/app/.lando.yml");
  expect(Result.isFailure(resolved) && resolved.failure.message).toContain(message);
  expect(Result.isSuccess(resolveConfigPath(tree, "tooling.test.cmds[1]", "/app/.lando.yml"))).toBe(true);
});

test.each([
  [
    "services.web.environment[0]",
    "`services.web.environment` is a map",
    ["services", "web", "environment", 0],
  ],
  [
    "services.web.environment[0].x",
    "`services.web.environment` is a map",
    ["services", "web", "environment", 0],
  ],
  ["services.web.image[0]", "`services.web.image` is a string", ["services", "web", "image", 0]],
  ["[0]", "The config root is a map", [0]],
] as const)("refuses %s instead of replacing what it meets with a list", (selector, message, issuePath) => {
  const tree = {
    services: { web: { image: "nginx", environment: { DB_HOST: "database", DB_PASSWORD: "x" } } },
  };
  const resolved = resolveConfigPath(tree, selector, "/app/.lando.yml");
  expect(Result.isFailure(resolved) && resolved.failure.message).toContain(message);
  expect(Result.isFailure(resolved) && resolved.failure.issues.map((issue) => issue.path)).toEqual([
    [...issuePath],
  ]);
});

test.each([
  ["./app", "string"],
  [0, "number"],
  [false, "boolean"],
] as const)("refuses a key on the scalar %p instead of replacing it with a map", (value, kind) => {
  const resolved = resolveConfigPath({ build: value }, "build.context", "/app/.lando.yml");
  expect(Result.isFailure(resolved) && resolved.failure).toMatchObject({
    _tag: "LandofileWriteValidationError",
    path: "build.context",
    issues: [{ path: ["build", "context"] }],
  });
  expect(Result.isFailure(resolved) && resolved.failure.message).toContain(`\`build\` is a ${kind}`);
  expect(Result.isFailure(resolved) && resolved.failure.remediation).toMatch(/`build`.*\bmap\b/u);
});

test.each([
  ["services.web.environment.APP_ENV", ["services", "web", "environment", "APP_ENV"]],
  ["services.web.environment.0", ["services", "web", "environment", "0"]],
  ["services.web.build.context", ["services", "web", "build", "context"]],
  ["services.web.command.first", ["services", "web", "command", "first"]],
  ["services.web.ports[0]", ["services", "web", "ports", 0]],
  ["services.web.command[0]", ["services", "web", "command", 0]],
  ["tooling.test.cmds[2]", ["tooling", "test", "cmds", 2]],
] as const)("resolves %s across matching containers, missing values, and null", (selector, path) => {
  const tree = {
    services: { web: { environment: { DB_HOST: "database" }, command: null } },
    tooling: { test: { cmds: ["first"] } },
  };
  const resolved = resolveConfigPath(tree, selector, "/app/.lando.yml");
  expect(Result.isSuccess(resolved) && resolved.success).toEqual([...path]);
});

test.each([
  ["tooling.test.cmds[+]", ["tooling", "test", "cmds", 1]],
  ["tooling.test.cmds[1]", ["tooling", "test", "cmds", 1]],
  ["tooling.other.cmds[+]", ["tooling", "other", "cmds", 0]],
  ["tooling.other.cmds[0]", ["tooling", "other", "cmds", 0]],
] as const)("a set at %s appends at the end of the list", (selector, path) => {
  const tree = { tooling: { test: { cmds: ["first"] } } };
  expect(resolveSetPath(tree, selector, "/app/.lando.yml")).toEqual(Result.succeed([...path]));
});

test.each([
  ["tooling.test.cmds[2]", ["tooling", "test", "cmds", 2], "has 1 entry", "`[0]` to `[0]`"],
  ["tooling.test.cmds.3", ["tooling", "test", "cmds", 3], "has 1 entry", "`[0]` to `[0]`"],
  ["tooling.other.cmds[1]", ["tooling", "other", "cmds", 1], "has 0 entries", "Append one entry"],
] as const)("refuses a set at %s past the end of the list", (selector, issuePath, message, remediation) => {
  const tree = { tooling: { test: { cmds: ["first"] } } };
  const resolved = resolveSetPath(tree, selector, "/app/.lando.yml");
  const list = selector.slice(0, selector.lastIndexOf("cmds") + 4);
  expect(Result.isFailure(resolved) && resolved.failure).toMatchObject({
    _tag: "LandofileWriteValidationError",
    path: selector,
    issues: [{ path: [...issuePath], reason: "index-past-end", suggestion: `Append with \`${list}[+]\`.` }],
  });
  expect(Result.isFailure(resolved) && resolved.failure.message).toContain(message);
  expect(Result.isFailure(resolved) && resolved.failure.remediation).toContain(remediation);
  expect(Result.isSuccess(resolveConfigPath(tree, selector, "/app/.lando.yml"))).toBe(true);
});

test.each([
  ["a[+].b", "set"],
  ["a[+][+]", "set"],
  ["a[+]", "address"],
  ["a.[+]", "set"],
  ["a[ + ]", "set"],
] as const)("refuses the append marker in %s for %s as a malformed selector", (selector, verb) => {
  const parsed = parseConfigPath(selector, "/app/.lando.yml", verb);
  expect(Result.isFailure(parsed) && parsed.failure).toMatchObject({
    _tag: "LandofileWriteValidationError",
    message: `\`${selector}\` is not a valid config path.`,
    path: selector,
  });
});

test("the write policy sees the list a final [+] appends to", () => {
  expect(parseConfigPath("tooling.test.cmds[+]", "/app/.lando.yml", "set")).toEqual(
    Result.succeed(["tooling", "test", "cmds"]),
  );
});

test("a read through [+] finds nothing", () => {
  expect(getAtPath({ list: ["a"] }, "list[+]")).toBeUndefined();
});
