import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { expressionCauseText } from "@lando/sdk/expressions";
import {
  SECRET_BINDING_SITES,
  SECRET_BINDING_SITES_SUGGESTION,
  SECRET_LOWERED_COMMAND_SITES,
  eligibleBindingPath,
  secretCommandBinding,
  secretReferenceSite,
} from "@lando/sdk/landofile";
import { executionSiteAt } from "@lando/sdk/landofile/execution-sites";

const repoRoot = resolve(import.meta.dirname, "../../..");

const examplePath = (pattern: string): Array<string | number> =>
  pattern.split(".").map((segment) => {
    if (segment === "<index>") return 0;
    return /^<.*>$/.test(segment) ? "TOKEN" : segment;
  });

test.each(SECRET_BINDING_SITES.flatMap((site) => site.paths))(
  "the fast binding predicate accepts %s",
  (pattern) => {
    expect(eligibleBindingPath(examplePath(pattern))).toBe(true);
  },
);

test.each([
  [["services", "app", "environment", 0]],
  [["tooling", "deploy", "env", 0]],
  [["toolingDefaults", "env", 0]],
  [["events", "post-start", 0, "env", 0]],
])("the fast binding predicate accepts list bindings %j", (path) => {
  expect(eligibleBindingPath(path)).toBe(true);
});

test.each([
  [["services", "web", "environment", "TOKEN"]],
  [["services", "web", "creds", "password"]],
  [["services", "web", "creds", "rootPassword"]],
  [["services", "web", "password"]],
  [["tooling", "deploy", "env", "TOKEN"]],
  [["tooling", "deploy", "cmds", 0, "env", "TOKEN"]],
  [["tooling", "deploy", "vars", "token", "env", "TOKEN"]],
  [["toolingDefaults", "env", "TOKEN"]],
  [["events", "post-start", 0, "env", "TOKEN"]],
])("secret-binding values carry no execution site of their own: %j", (path) => {
  // Binding permission comes only from eligibleBindingPath. The enclosing tooling
  // `cmds` array is the one execution site an env value can inherit.
  const match = executionSiteAt(path);
  if (path[0] === "tooling" && path[2] === "cmds") {
    expect(match).toEqual({ site: "tooling-cmds", relativePath: [0, "env", "TOKEN"] });
    return;
  }
  expect(match).toBeUndefined();
});

test.each([
  [["services", "app", "command"], "service-command"],
  [["services", "app", "entrypoint"], "service-entrypoint"],
  [["services", "app", "healthcheck"], "healthcheck"],
  [["tooling", "deploy", "cmd"], "tooling-cmd"],
  [["tooling", "deploy", "cmds", 0], "tooling-cmds"],
  [["tooling", "deploy", "vars", "token", "sh"], "tooling-var"],
  [["events", "post-start", 0], "event-step"],
  [["events", "post-start", 0, "cmd"], "event-step"],
  [["events", "post-start", 0, "defer"], "event-step"],
] as const)("command sites classify without granting binding permission: %j", (path, site) => {
  expect(eligibleBindingPath(path)).toBe(false);
  expect(executionSiteAt(path)?.site).toBe(site);
});

test.each([
  [["services", "x", "environment", "K"], true],
  [["services", "x", "creds", "password"], true],
  [["services", "a", "dotenv", "values", "K"], false],
  [["services", "x", "creds", "rootPassword"], true],
  [["services", "x", "password"], false],
  [["tooling", "t", "env", "K"], true],
  [["tooling", "t", "cmds", 0, "env", "K"], true],
  [["toolingDefaults", "env", "K"], true],
  [["events", "e", 0, "env", "K"], true],
  [["services", "x", "environment"], false],
  [["services", "x", "environment", "K", "extra"], false],
  [["services", "x", "creds", "user"], false],
  [["services", "x", "password", "extra"], false],
  [["tooling", "t", "cmds", 0, "cmd"], false],
  [["tooling", "t", "env"], false],
  [["toolingDefaults", "env"], false],
  [["events", "e", "x", "env", "K"], false],
  [["events", "e", 0, "env"], false],
  // Preserve the existing matcher contract: only event indices are type-checked.
  [["tooling", "t", "cmds", "x", "env", "K"], true],
] as const)("eligibleBindingPath(%j) is %s", (path, expected) => {
  // Given a candidate authored path.
  // When
  const eligible = eligibleBindingPath(path);
  // Then
  expect(eligible).toBe(expected);
});

test("the secret guide table matches the shipped binding sites in order", async () => {
  // Given
  const guide = await Bun.file(resolve(repoRoot, "docs/guides/config/secret-stores.mdx")).text();
  const listFormat = new Intl.ListFormat("en", { type: "disjunction" });
  // When
  const table = [
    "| Site | YAML path |",
    "| --- | --- |",
    ...SECRET_BINDING_SITES.map(
      (site) =>
        `| ${site.label.charAt(0).toUpperCase() + site.label.slice(1)} | ${listFormat.format(site.paths.map((path) => `\`${path}\``))} |`,
    ),
  ].join("\n");
  // Then
  expect(guide, `Paste this binding-site table into the guide:\n${table}`).toContain(table);
});

test.each(SECRET_LOWERED_COMMAND_SITES.flatMap((site) => site.paths))(
  "a reference in the command text at %s is lowered",
  (pattern) => {
    expect(secretReferenceSite(examplePath(pattern))).toBe("lowered-command");
  },
);

test.each([
  [["tooling", "deploy", "cmd", 1]],
  [["tooling", "deploy", "cmds", 0, "env", "TOKEN"]],
  [["tooling", "deploy", "description"]],
  [["services", "app", "command"]],
  [["events", "post-start", 0, "task"]],
] as const)("a reference outside the lowered command text at %j is not lowered", (path) => {
  expect(secretReferenceSite(path)).not.toBe("lowered-command");
});

test.each(
  [...SECRET_BINDING_SITES, ...SECRET_LOWERED_COMMAND_SITES].map((site) => site.label.replaceAll("`", "")),
)("a refused secret reference names %s", (label) => {
  // Given / When
  const { suggestion } = expressionCauseText({ _tag: "SecretNotAdmitted" });
  // Then: every site that admits a reference is named, so none goes missing from the advice.
  expect(suggestion).toBe(SECRET_BINDING_SITES_SUGGESTION);
  expect(suggestion).toContain(label);
});

test.each([
  [["tooling", "deploy", "cmd"], ["tooling", "deploy", "env"], false],
  [["tooling", "deploy"], ["tooling", "deploy", "env"], true],
  [["tooling", "deploy", "cmds", 1], ["tooling", "deploy", "env"], false],
  [["tooling", "deploy", "cmds", 1, "cmd"], ["tooling", "deploy", "cmds", 1, "env"], false],
  [["tooling", "deploy", "vars", "token", "sh"], ["tooling", "deploy", "vars", "token", "env"], false],
  [["events", "post-start", 0], ["events", "post-start", 0, "env"], true],
  [["events", "post-start", 0, "defer"], ["events", "post-start", 0, "env"], false],
] as const)("a secret in the command at %j binds through %j", (path, env, objectForm) => {
  expect(secretCommandBinding(path)).toEqual({ env, objectForm });
});
