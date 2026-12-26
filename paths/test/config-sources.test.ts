import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ConfigSourceInputs,
  InvalidConfigFile,
  InvalidConfigRoot,
  RejectedEnvRoot,
  coldSettings,
  mergeGlobalConfigSources,
  readGlobalConfigSources,
} from "../src/config-sources.ts";
import { envOverlayWithVariables } from "../src/overlay.ts";
import {
  makeLandoPaths,
  resolveConfigDiscovery,
  resolveLandoRoots,
  resolveLandoRootsFromSources,
} from "../src/paths.ts";

const roots: string[] = [];
const fixture = (): ConfigSourceInputs => {
  const root = mkdtempSync(join(tmpdir(), "lando-config-sources-"));
  roots.push(root);
  mkdirSync(join(root, "config.d"));
  return {
    env: {},
    sources: { user: true, env: true },
    rootOverrides: { userConfRoot: root, home: root, platform: "linux" },
  };
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("orders defaults, main file, lexical yml drop-ins, env and host", () => {
  // Given distinct provider choices at every precedence level and a non-yml file.
  const input = fixture();
  const root = input.rootOverrides?.userConfRoot ?? "";
  writeFileSync(join(root, "config.yml"), "defaultProvider: file\n");
  writeFileSync(join(root, "config.d", "20-last.yml"), "defaultProvider: last\n");
  writeFileSync(join(root, "config.d", "10-first.yml"), "defaultProvider: first\n");
  writeFileSync(join(root, "config.d", "99-ignore.yaml"), "defaultProvider: ignored\n");
  // When acquiring the full stack.
  const stack = readGlobalConfigSources({
    ...input,
    env: { LANDO_CONFIG__DEFAULT_PROVIDER: "env" },
    host: { defaultProvider: "host" },
  });
  // Then the stack preserves precedence and each prefix selects its last contribution.
  expect(stack.map((layer) => layer.layer)).toEqual([
    "default",
    "config-file",
    "config-drop-in",
    "config-drop-in",
    "env",
    "host",
  ]);
  expect(
    [1, 2, 3, 4, 5, 6].map((length) => mergeGlobalConfigSources(stack.slice(0, length)).tree.defaultProvider),
  ).toEqual([undefined, "file", "first", "last", "env", "host"]);
});

test("captures syntax errors independently without discarding the remaining layers", () => {
  // Given malformed documents at both file tiers and a valid later drop-in.
  const input = fixture();
  const root = input.rootOverrides?.userConfRoot ?? "";
  writeFileSync(join(root, "config.yml"), "router: [\n");
  writeFileSync(join(root, "config.d", "10-bad.yml"), "router: [\n");
  writeFileSync(join(root, "config.d", "20-good.yml"), "defaultRenderer: plain\n");
  // When acquiring, not decoding, the source stack.
  const stack = readGlobalConfigSources(input);
  // Then both failing files retain their own error and the good layer is still acquired.
  expect(
    stack.filter((layer) => "error" in layer).map((layer) => ("file" in layer ? layer.file : "")),
  ).toEqual([join(root, "config.yml"), join(root, "config.d", "10-bad.yml")]);
  for (const layer of stack) {
    if ("error" in layer) expect(layer.error).toMatchObject({ line: 1, column: 9 });
  }
  expect(mergeGlobalConfigSources(stack).tree.defaultRenderer).toBe("plain");
});

test("keeps roots and effective config aligned without relocating discovery", () => {
  // Given file roots overridden by a lexical drop-in that attempts relocation.
  const input = fixture();
  const root = input.rootOverrides?.userConfRoot ?? "";
  writeFileSync(join(root, "config.yml"), "userDataRoot: /file/data\n");
  writeFileSync(
    join(root, "config.d", "roots.yml"),
    "userConfRoot: /ignored/conf\nuserDataRoot: /drop/data\n",
  );
  // When resolving both consumers from the same inputs.
  const merged = mergeGlobalConfigSources(readGlobalConfigSources(input)).tree;
  const paths = makeLandoPaths({ ...input.rootOverrides, env: input.env, sources: input.sources });
  // Then file discovery is fixed and the other roots honor drop-ins.
  expect(paths.roots.userConfRoot).toBe(root);
  expect(paths.roots.userDataRoot).toBe("/drop/data");
  for (const [key, value] of Object.entries(paths.roots)) expect(merged[key]).toBe(value);
});

test.each([
  "logLevel: none\nlogLevel: debug\nuserDataRoot: /hidden\n",
  "notes: |2\n  userDataRoot: /hidden\n",
  "notes: >2\n  userDataRoot: /hidden\n",
  'notes: "unterminated',
])("only higher-precedence roots can select state past a rejected file: %s", (bad) => {
  const input = fixture();
  const conf = input.rootOverrides?.userConfRoot ?? "";
  writeFileSync(join(conf, "config.yml"), "userDataRoot: /earlier\n");
  writeFileSync(join(conf, "config.d", "10-bad.yml"), bad);
  const roots = (key: "userDataRoot" | "userCacheRoot") =>
    resolveLandoRootsFromSources(readGlobalConfigSources(input), [key]);
  expect(() => roots("userDataRoot")).toThrow("10-bad.yml");
  writeFileSync(join(conf, "config.d", "20-good.yml"), "userDataRoot: /later\n");
  expect(roots("userDataRoot").userDataRoot).toBe("/later");
  expect(() => roots("userCacheRoot")).toThrow("10-bad.yml");
});

test("hermetic policy skips files and LANDO root and config environment variables", () => {
  // Given invalid user files and hostile root variables, with explicit platform identity.
  const input = fixture();
  const root = input.rootOverrides?.userConfRoot ?? "";
  writeFileSync(join(root, "config.yml"), "router: [\n");
  const env = { LANDO_USER_DATA_ROOT: "/env/data", LANDO_CONFIG__USER_CACHE_ROOT: "/env/cache" };
  const sources = { user: false, env: false };
  // When acquiring and resolving with both external sources disabled.
  const stack = readGlobalConfigSources({ ...input, env, sources });
  const paths = makeLandoPaths({ ...input.rootOverrides, env, sources });
  // Then only default/host layers exist and both consumers choose platform defaults.
  expect(stack.map((layer) => layer.layer)).toEqual(["default", "host"]);
  expect(paths.roots.userDataRoot).toBe(join(root, ".local/share/lando"));
  for (const [key, value] of Object.entries(paths.roots))
    expect(mergeGlobalConfigSources(stack).tree[key]).toBe(value);
});

test.each([
  { user: false, env: true, expected: "/env/data" },
  { user: true, env: false, expected: "/file/data" },
])("source switches operate independently when user=$user and env=$env", ({ user, env, expected }) => {
  // Given conflicting user and environment roots.
  const input = fixture();
  writeFileSync(join(input.rootOverrides?.userConfRoot ?? "", "config.yml"), "userDataRoot: /file/data\n");
  // When exactly one external source is enabled.
  const stack = readGlobalConfigSources({
    ...input,
    env: { LANDO_USER_DATA_ROOT: "/env/data" },
    sources: { user, env },
  });
  // Then only that source supplies the effective root.
  expect(mergeGlobalConfigSources(stack).tree.userDataRoot).toBe(expected);
});

test.each([
  ["LANDO_CONFIG__ROUTER__HTTP_PORT", ["router", "httpPort"]],
  ["LANDO_ROUTER_HTTP_PORT", ["router", "httpPort"]],
  ["LANDO_ROUTER_DEFAULT_DOMAIN", ["router", "defaultDomain"]],
  ["LANDO_USER_DATA_ROOT", ["userDataRoot"]],
])("records the exact spelling of %s", (name, path) => {
  // Given a supplied variable, including a friendly or root alias.
  const env = { [String(name)]: "1234" };
  // When projecting the environment.
  const overlay = envOverlayWithVariables(env);
  // Then segment-array identities map back to the supplied name.
  expect(overlay.variables.get(JSON.stringify(path))).toBe(name);
});

test("friendly aliases replace generic ancestry without stale variable descendants", () => {
  // Given a generic map replaced whole by a friendly alias.
  const env = {
    LANDO_CONFIG__SERVICE_DEFAULTS: '{"labels":{"com.example.owner":"old"}}',
    LANDO_SERVICE_DEFAULTS_LABELS: '{"new":"value"}',
  };
  // When applying aliases.
  const overlay = envOverlayWithVariables(env);
  // Then both effective content and provenance belong solely to the friendly alias.
  expect(overlay.tree).toEqual({ serviceDefaults: { labels: { new: "value" } } });
  expect(overlay.variables.get('["serviceDefaults","labels"]')).toBe("LANDO_SERVICE_DEFAULTS_LABELS");
});

test("replacement clears descendant origins while map merge preserves siblings", () => {
  // Given a file map, a replacing scalar, and a new host map.
  const stack = [
    { layer: "config-file", file: "/config.yml", tree: { router: { httpsPort: 8443 } } },
    { layer: "config-drop-in", file: "/config.d/replace.yml", tree: { router: false } },
    { layer: "host", tree: { router: { httpPort: 8080 } } },
  ] as const;
  // When folding all layers.
  const merged = mergeGlobalConfigSources(stack);
  // Then a removed descendant inherits the replacement ancestor, never the old file.
  expect(merged.tree.router).toEqual({ httpPort: 8080 });
  expect(merged.originAt(["router", "httpsPort"]).layer.layer).toBe("host");
});

test.each(["root aliases", "generic overlays"])("empty %s preserve lower-precedence file roots", (kind) => {
  // Given authored roots and empty environment assignments for all non-discovery roots.
  const input = fixture();
  const root = input.rootOverrides?.userConfRoot ?? "";
  writeFileSync(
    join(root, "config.yml"),
    "userDataRoot: /file/data\nuserCacheRoot: /file/cache\nsystemPluginRoot: /file/system\n",
  );
  const env =
    kind === "root aliases"
      ? { LANDO_USER_DATA_ROOT: "", LANDO_USER_CACHE_ROOT: "", LANDO_SYSTEM_PLUGIN_ROOT: "" }
      : {
          LANDO_CONFIG__USER_DATA_ROOT: "",
          LANDO_CONFIG__USER_CACHE_ROOT: "",
          LANDO_CONFIG__SYSTEM_PLUGIN_ROOT: "",
        };
  // When resolving the shared stack and paths.
  const merged = mergeGlobalConfigSources(readGlobalConfigSources({ ...input, env })).tree;
  const paths = makeLandoPaths({ ...input.rootOverrides, env });
  // Then empty assignments are unset rather than erasing authored roots.
  expect(paths.roots).toEqual({
    userConfRoot: root,
    userDataRoot: "/file/data",
    userCacheRoot: "/file/cache",
    systemPluginRoot: "/file/system",
  });
  for (const [key, value] of Object.entries(paths.roots)) expect(merged[key]).toBe(value);
});

test.each(["host", "runtime option", "generic overlay"])(
  "empty %s discovery root falls through to root env",
  (kind) => {
    // Given a real env-selected config directory and an empty higher-precedence selector.
    const input = fixture();
    const root = input.rootOverrides?.userConfRoot ?? "";
    writeFileSync(join(root, "config.yml"), "userDataRoot: /env-discovered/data\n");
    const env = {
      LANDO_USER_CONF_ROOT: root,
      ...(kind === "generic overlay" ? { LANDO_CONFIG__USER_CONF_ROOT: "" } : {}),
    };
    const rootOverrides = {
      platform: "linux",
      home: root,
      ...(kind === "runtime option" ? { userConfRoot: "" } : {}),
    };
    const host = kind === "host" ? { userConfRoot: "" } : {};
    // When discovering files and resolving the effective roots.
    const stack = readGlobalConfigSources({ ...input, rootOverrides, host, env });
    const paths = makeLandoPaths({ ...rootOverrides, host, env });
    // Then both consumers discover the env-selected file and retain its data root.
    expect(paths.roots.userConfRoot).toBe(root);
    expect(paths.roots.userDataRoot).toBe("/env-discovered/data");
    expect(mergeGlobalConfigSources(stack).tree.userConfRoot).toBe(root);
  },
);

test("refuses an unresolved data root when an existing config file cannot be read", () => {
  const input = fixture();
  const file = join(input.rootOverrides?.userConfRoot ?? "", "config.yml");
  mkdirSync(file);
  expect(() => resolveLandoRootsFromSources(readGlobalConfigSources(input), ["userDataRoot"])).toThrow(file);
  expect(() => resolveLandoRootsFromSources(readGlobalConfigSources(input), ["userDataRoot"])).toThrow(
    expect.objectContaining({ line: undefined, column: undefined }),
  );
  const overridden = readGlobalConfigSources({ ...input, env: { LANDO_USER_DATA_ROOT: "/explicit" } });
  expect(resolveLandoRootsFromSources(overridden, ["userDataRoot"]).userDataRoot).toBe("/explicit");
});

test("ambiguous roots cannot fall back to files or root aliases", () => {
  const input = fixture();
  writeFileSync(join(input.rootOverrides?.userConfRoot ?? "", "config.yml"), "userDataRoot: /file/data\n");
  const env = {
    LANDO_USER_DATA_ROOT: "/alias",
    LANDO_CONFIG__USER_DATA_ROOT: "/one",
    LANDO_CONFIG__user_data_root: "/two",
  };
  const stack = readGlobalConfigSources({ ...input, env });
  expect(() => resolveLandoRootsFromSources(stack, ["userDataRoot"])).toThrow(RejectedEnvRoot);
  expect(() => resolveLandoRootsFromSources(stack, ["userConfRoot"])).toThrow(RejectedEnvRoot);
  expect(() => resolveLandoRootsFromSources(stack)).toThrow(RejectedEnvRoot);
  expect(() => resolveLandoRoots({ ...input.rootOverrides, env })).toThrow(RejectedEnvRoot);
  expect(() => makeLandoPaths({ ...input.rootOverrides, env })).toThrow(RejectedEnvRoot);
  expect(
    resolveLandoRootsFromSources(readGlobalConfigSources({ ...input, env, host: { userDataRoot: "/host" } }))
      .userDataRoot,
  ).toBe("/host");
  expect(
    resolveLandoRootsFromSources(
      readGlobalConfigSources({ ...input, env, sources: { user: true, env: false } }),
      ["userDataRoot"],
    ).userDataRoot,
  ).toBe("/file/data");
  expect(
    resolveLandoRootsFromSources(
      readGlobalConfigSources({
        ...input,
        env: { ...env, LANDO_USER_DATA_ROOT: "", LANDO_CONFIG__user_data_root: "" },
      }),
      ["userDataRoot"],
    ).userDataRoot,
  ).toBe("/one");
});

test("invalid cache root cannot fall back to a platform default", () => {
  const input = fixture();
  writeFileSync(join(input.rootOverrides?.userConfRoot ?? "", "config.yml"), "userCacheRoot: 42\n");
  expect(() => makeLandoPaths({ ...input.rootOverrides, env: input.env })).toThrow(InvalidConfigRoot);
});

test("config discovery ignores an ambiguous data root", () => {
  const input = fixture();
  const root = input.rootOverrides?.userConfRoot ?? "";
  const env = { LANDO_USER_DATA_ROOT: "/one", LANDO_CONFIG__USER_DATA_ROOT: "/two" };
  expect(resolveConfigDiscovery({ ...input, env })).toEqual({
    userConfRoot: root,
    configFile: join(root, "config.yml"),
  });
});

test("ambiguous discovery root prevents reading files from a fallback directory", () => {
  const input = fixture();
  const env = { LANDO_CONFIG__USER_CONF_ROOT: "/one", LANDO_CONFIG__user_conf_root: "/two" };
  const rootOverrides = { ...input.rootOverrides, userConfRoot: "" };
  expect(() => resolveConfigDiscovery({ rootOverrides, env })).toThrow(RejectedEnvRoot);
  const stack = readGlobalConfigSources({ ...input, rootOverrides, env });
  expect(stack.map(({ layer }) => layer)).toEqual(["default", "env", "host"]);
  expect(() => resolveLandoRootsFromSources(stack, ["userConfRoot"])).toThrow(RejectedEnvRoot);
  expect(() => resolveLandoRootsFromSources(stack, ["userDataRoot"])).toThrow(RejectedEnvRoot);
  expect(coldSettings(stack)(["router", "httpPort"])).toMatchObject({ _tag: "unreadable" });
  const fixed = readGlobalConfigSources({ ...input, env });
  expect(resolveLandoRootsFromSources(fixed, ["userConfRoot"]).userConfRoot).toBe(
    input.rootOverrides?.userConfRoot ?? "",
  );
});
test.each([
  [String.raw`notes: "bad\q"`, "Invalid YAML escape or Unicode code point at line 1, column 12"],
  ["notes: |2", "Block scalar indentation indicators are not supported at line 1, column 8"],
])("reports the rejected config file and located category for %s", (yaml, category) => {
  const input = fixture();
  const file = join(input.rootOverrides?.userConfRoot ?? "", "config.yml");
  writeFileSync(file, yaml);
  const resolve = () => resolveLandoRootsFromSources(readGlobalConfigSources(input), ["userDataRoot"]);
  expect(resolve).toThrow(InvalidConfigFile);
  expect(resolve).toThrow(
    expect.objectContaining({ message: `Invalid YAML in config file ${file}: ${category}` }),
  );
});

test("invalid discovery root prevents fallback file acquisition", () => {
  const input = fixture();
  const env = { LANDO_CONFIG__USER_CONF_ROOT: "42" };
  expect(() =>
    resolveConfigDiscovery({ rootOverrides: { ...input.rootOverrides, userConfRoot: "" }, env }),
  ).toThrow(InvalidConfigRoot);
  const stack = readGlobalConfigSources({
    ...input,
    rootOverrides: { ...input.rootOverrides, userConfRoot: "" },
    env,
  });
  expect(stack.map(({ layer }) => layer)).toEqual(["default", "env", "host"]);
  expect(() => resolveLandoRootsFromSources(stack, ["userConfRoot"])).toThrow(InvalidConfigRoot);
  expect(() => resolveLandoRootsFromSources(stack, ["userDataRoot"])).toThrow(InvalidConfigRoot);
  const fixed = readGlobalConfigSources({ ...input, env });
  expect(resolveLandoRootsFromSources(fixed, ["userConfRoot"]).userConfRoot).toBe(
    input.rootOverrides?.userConfRoot ?? "",
  );
});

test("cold settings expose uncertainty only until a higher layer conclusively sets the value", () => {
  const input = fixture();
  const file = join(input.rootOverrides?.userConfRoot ?? "", "config.yml");
  writeFileSync(file, "router: [\n");
  const env = {
    LANDO_CONFIG__ROUTER__HTTP_PORT: "8080",
    LANDO_ROUTER_HTTP_PORT: "8081",
    LANDO_ROUTER_HTTPS_PORT: "8443",
    LANDO_SERVICE_DEFAULTS_LABELS: '{"kept":"yes"}',
  };
  const read = coldSettings(readGlobalConfigSources({ ...input, env }));
  expect(read(["router", "httpPort"])).toEqual({
    _tag: "ambiguous",
    variables: ["LANDO_CONFIG__ROUTER__HTTP_PORT", "LANDO_ROUTER_HTTP_PORT"],
  });
  expect(read(["router", "httpsPort"])).toMatchObject({
    _tag: "known",
    value: 8443,
    layer: { layer: "env" },
  });
  expect(read(["router", "bindAddress"])).toEqual({ _tag: "unreadable", file });
  const emptyRoot = coldSettings(readGlobalConfigSources({ ...input, host: { userDataRoot: "" } }));
  expect(emptyRoot(["userDataRoot"])).toEqual({ _tag: "unreadable", file });
  expect(read(["router"])).toMatchObject({ _tag: "ambiguous" });
  expect(read(["serviceDefaults", "labels", "missing"])).toEqual({ _tag: "absent" });
  expect(read(["userConfRoot"])).toMatchObject({ _tag: "known", value: input.rootOverrides?.userConfRoot });
  const fixed = coldSettings(
    readGlobalConfigSources({ ...input, env, host: { router: { httpPort: 9090 } } }),
  );
  expect(fixed(["router", "httpPort"])).toMatchObject({ _tag: "known", value: 9090 });
  const scalar = coldSettings(readGlobalConfigSources({ ...input, env, host: { router: false } }));
  expect(scalar(["router", "bindAddress"])).toEqual({ _tag: "absent" });
});

test("a root alias and generic root alone conflict, without selecting a fallback", () => {
  const input = fixture();
  const env = { LANDO_USER_DATA_ROOT: "/one", LANDO_CONFIG__USER_DATA_ROOT: "/two" };
  const stack = readGlobalConfigSources({ ...input, env });
  expect(() => resolveLandoRootsFromSources(stack, ["userDataRoot"])).toThrow(RejectedEnvRoot);
  expect(coldSettings(stack)(["userDataRoot"])).toEqual({
    _tag: "ambiguous",
    variables: ["LANDO_CONFIG__USER_DATA_ROOT", "LANDO_USER_DATA_ROOT"],
  });
});

test.each([
  { value: "{}", custom: {} },
  { value: '{"b":"meta:version"}', custom: { b: "meta:version" } },
])(
  "an environment commandAliases.custom of $value replaces the config file's bindings",
  ({ value, custom }) => {
    // Given a config.yml binding and a whole-value environment map
    const input = fixture();
    const root = input.rootOverrides?.userConfRoot ?? "";
    writeFileSync(
      join(root, "config.yml"),
      "commandAliases:\n  custom:\n    a: meta:version\n  excludes:\n    - list\n",
    );
    const stack = readGlobalConfigSources({
      ...input,
      env: { LANDO_CONFIG__COMMAND_ALIASES__CUSTOM: value, LANDO_CONFIG__COMMAND_ALIASES__EXCLUDES: "[]" },
    });
    // When the sources merge
    const { tree } = mergeGlobalConfigSources(stack);
    // Then the environment value is the whole map and list, as for serviceDefaults.environment
    expect(tree.commandAliases).toEqual({ custom, excludes: [] });
    expect(coldSettings(stack)(["commandAliases", "custom"])).toMatchObject({ _tag: "known", value: custom });
  },
);
