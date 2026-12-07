import { expect, test } from "bun:test";
import { Result } from "effect";
import { getAtPath, resolveSelector, setAtPath, unsetAtPath } from "../../src/config-write/dot-path.ts";
import {
  parseConfigPath,
  resolveConfigPath,
  resolveSetPath,
  resolveWriteTarget,
  selectConfigValue,
} from "../../src/config-write/selector.ts";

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
  expect(Result.isSuccess(resolved) && resolved.success.path).toEqual([...path]);
});

test.each([
  ["tooling.test.cmds[+]", ["tooling", "test", "cmds", 1]],
  ["tooling.test.cmds[1]", ["tooling", "test", "cmds", 1]],
  ["tooling.other.cmds[+]", ["tooling", "other", "cmds", 0]],
  ["tooling.other.cmds[0]", ["tooling", "other", "cmds", 0]],
] as const)("a set at %s appends at the end of the list", (selector, path) => {
  const tree = { tooling: { test: { cmds: ["first"] } } };
  expect(Result.map(resolveSetPath(tree, selector, "/app/.lando.yml"), ({ path }) => path)).toEqual(
    Result.succeed([...path]),
  );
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

test.each([
  [{ list: ["a"] }, "list[+]"],
  [{ list: ["a"] }, "list[+].x"],
  [{ map: { "0": "zero" } }, "map[+]"],
  [{ scalar: "s" }, "scalar[+]"],
  [{}, "absent[+]"],
])("a read through [+] finds nothing in %j at %s", (tree, selector) => {
  expect(getAtPath(tree, selector)).toBeUndefined();
  expect(selectConfigValue(tree, selector, "/app/.lando.yml")).toEqual(Result.succeed(undefined));
});

const schedule = {
  jobs: [
    { name: "report", every: "hourly" },
    { name: 1, every: "daily" },
    { name: true },
    { name: null },
    "name=shorthand",
    ["name", "nested"],
    { title: "report" },
    { name: "twin" },
    { name: "twin" },
  ],
};

test.each([
  ["jobs[name=report].every", { _tag: "Resolved", path: ["jobs", 0, "every"] }],
  ['jobs[name="report"]', { _tag: "Resolved", path: ["jobs", 0] }],
  ['jobs["name"=report]', { _tag: "Resolved", path: ["jobs", 0] }],
  ["jobs[title=report]", { _tag: "Resolved", path: ["jobs", 6] }],
  ["jobs[name=1]", { _tag: "Unmatched", list: ["jobs"] }],
  ["jobs[name=true]", { _tag: "Unmatched", list: ["jobs"] }],
  ["jobs[name=null]", { _tag: "Unmatched", list: ["jobs"] }],
  ["jobs[name=shorthand]", { _tag: "Unmatched", list: ["jobs"] }],
  ["jobs[name=nested]", { _tag: "Unmatched", list: ["jobs"] }],
  ["jobs[name=missing]", { _tag: "Unmatched", list: ["jobs"] }],
  ["absent[name=report]", { _tag: "Unmatched", list: ["absent"] }],
  ["jobs[name=twin].every", { _tag: "Ambiguous", list: ["jobs"], indexes: [7, 8] }],
  ["jobs.[name=report]", { _tag: "Malformed" }],
] as const)("resolves %s against the entries' own string fields", (selector, expected) => {
  expect(resolveSelector(schedule, selector)).toMatchObject(expected);
});

test("records which path position each entry selector chose", () => {
  const tree = { a: [{ id: "x", b: [{ id: "y" }, { id: "z" }] }] };
  expect(resolveSelector(tree, "a[id=x].b[id=z]")).toEqual({
    _tag: "Resolved",
    path: ["a", 0, "b", 1],
    selected: [
      { position: 1, field: "id", value: "x" },
      { position: 3, field: "id", value: "z" },
    ],
  });
});

test("a field inherited from the prototype never matches", () => {
  expect(resolveSelector({ list: [{}] }, "list[constructor=Object]")).toMatchObject({ _tag: "Unmatched" });
});

test.each([
  ["jobs[name=twin]", { _tag: "Ambiguous" }],
  ["jobs[name=missing]", { _tag: "Unmatched" }],
])("reads through %s as missing", (selector, resolution) => {
  expect(resolveSelector(schedule, selector)).toMatchObject(resolution);
  expect(getAtPath(schedule, selector)).toBeUndefined();
});

test.each([
  [
    "services.web.environment[name=x]",
    "`services.web.environment` is a map",
    ["services", "web", "environment", 0],
  ],
  ["services.web.image[name=x]", "`services.web.image` is a string", ["services", "web", "image", 0]],
  ["services.web.ports.x[name=x]", "`services.web.ports` is a list", ["services", "web", "ports", "x"]],
] as const)("a write refuses %s where the entry selector meets no list", (selector, message, issuePath) => {
  const tree = { services: { web: { image: "nginx", environment: { A: "1" }, ports: ["80"] } } };
  const resolved = resolveWriteTarget(tree, selector, "/app/.lando.yml");
  expect(Result.isFailure(resolved) && resolved.failure.message).toContain(message);
  expect(Result.isFailure(resolved) && resolved.failure.issues.map((issue) => issue.path)).toEqual([
    [...issuePath],
  ]);
});

test("a write refuses an ambiguous entry selector naming every match", () => {
  const resolved = resolveWriteTarget(schedule, "jobs[name=twin].every", "/app/.lando.yml");
  expect(Result.isFailure(resolved) && resolved.failure).toMatchObject({
    _tag: "LandofileWriteValidationError",
    path: "jobs[name=twin].every",
    issues: [
      {
        path: ["jobs"],
        reason: "ambiguous-selector",
        suggestion: "Select one by index, for example `jobs[7]`.",
      },
    ],
  });
  expect(Result.isFailure(resolved) && resolved.failure.remediation).toContain("`jobs[7]`, `jobs[8]`");
});

test("a set refuses an unmatched entry selector and points at appending", () => {
  const resolved = resolveSetPath(schedule, "jobs[name=nightly].every", "/app/.lando.yml");
  expect(Result.isFailure(resolved) && resolved.failure).toMatchObject({
    _tag: "LandofileWriteValidationError",
    path: "jobs[name=nightly].every",
    issues: [
      {
        path: ["jobs"],
        reason: "no-match",
        suggestion: 'Append one with `jobs[+]` whose `name` is "nightly".',
      },
    ],
  });
  expect(resolveWriteTarget(schedule, "jobs[name=nightly].every", "/app/.lando.yml")).toEqual(
    Result.succeed({ _tag: "Unmatched", list: ["jobs"], field: "name", value: "nightly" }),
  );
});
