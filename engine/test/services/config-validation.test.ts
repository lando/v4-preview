import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGlobalConfigSources } from "@lando/paths/config-sources";
import { ConfigError } from "@lando/sdk/errors";
import { ConfigService } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  decodeGlobalConfigFile,
  decodeGlobalConfigSources,
  hostEventsShellConfigError,
} from "../../src/config/global-config.ts";
import { layer } from "../../src/services/config";

let root = "";
const previous = new Map<string, string>();
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-config-validation-"));
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith("LANDO_") && value !== undefined) {
      previous.set(name, value);
      delete process.env[name];
    }
  }
  process.env.LANDO_USER_CONF_ROOT = root;
  process.env.LANDO_USER_DATA_ROOT = join(root, "data");
  process.env.LANDO_USER_CACHE_ROOT = join(root, "cache");
});
afterEach(async () => {
  for (const name of Object.keys(process.env)) if (name.startsWith("LANDO_")) delete process.env[name];
  for (const [name, value] of previous) process.env[name] = value;
  previous.clear();
  await rm(root, { recursive: true, force: true });
});

const load = () =>
  Effect.runPromise(
    Effect.result(Effect.flatMap(ConfigService, (service) => service.load).pipe(Effect.provide(layer))),
  );

test("attributes dotted label keys to their environment override", async () => {
  // Given a valid file and an invalid map value whose key contains dots.
  await writeFile(join(root, "config.yml"), "router:\n  httpPort: 8080\n");
  process.env.LANDO_SERVICE_DEFAULTS_LABELS = '{"com.example.owner":{"bad":true}}';
  // When the merged configuration is loaded.
  const result = await load();
  // Then the original key remains one segment and repair targets the environment.
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure.issues?.map((issue) => issue.path)).toEqual([
    ["serviceDefaults", "labels", "com.example.owner"],
  ]);
  expect(result.failure.message).not.toContain("Invalid config file");
  expect(result.failure.remediation).toContain("environment override");
  expect(result.failure.remediation).not.toContain("lando config set");
});

test("appends conflicts with explicit env provenance alongside independently invalid file settings", async () => {
  await writeFile(join(root, "config.yml"), "router:\n  httpPort: 99999\n");
  process.env.LANDO_CONFIG__ROUTER__HTTPS_PORT = "8443";
  process.env.LANDO_CONFIG__ROUTER____HTTPS_PORT = "9443";
  process.env.LANDO_ROUTER_HTTPS_PORT = "443";
  const result = await load();
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure.issues).toMatchObject([
    { path: ["router", "httpPort"], source: { layer: "config-file", file: join(root, "config.yml") } },
    {
      reason: "env-conflict",
      path: ["router", "httpsPort"],
      source: { layer: "env", variable: "LANDO_CONFIG__ROUTER__HTTPS_PORT", path: ["router", "httpsPort"] },
      related: [
        {
          path: ["router", "httpsPort"],
          source: {
            layer: "env",
            variable: "LANDO_CONFIG__ROUTER____HTTPS_PORT",
            path: ["router", "httpsPort"],
          },
        },
        {
          path: ["router", "httpsPort"],
          source: { layer: "env", variable: "LANDO_ROUTER_HTTPS_PORT", path: ["router", "httpsPort"] },
        },
      ],
    },
  ]);
  expect(result.failure.remediation).not.toContain(
    "Unset or fix the environment override for router.httpsPort",
  );
});

test.each([
  { value: "42", reason: undefined },
  { value: "/different", reason: "env-conflict" },
])("host override does not hide invalid env roots: $value", ({ value, reason }) => {
  const stack = readGlobalConfigSources({
    env: {
      ...process.env,
      LANDO_CONFIG__USER_DATA_ROOT: value,
      ...(reason === undefined ? { LANDO_USER_DATA_ROOT: undefined } : {}),
    },
    host: { userDataRoot: join(root, "host") },
    sources: { user: true, env: true },
  });
  const result = decodeGlobalConfigSources(stack, { excessKeys: "error" });
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure.issues).toMatchObject([
    {
      path: ["userDataRoot"],
      source: { layer: "env", variable: "LANDO_CONFIG__USER_DATA_ROOT" },
      ...(reason === undefined ? {} : { reason }),
    },
  ]);
});
test.each([
  {
    host: "hostEvents:\n  pre-start:\n    - echo container\n",
    hostPath: ["hostEvents", "pre-start", 0],
    router: "  httpPort: 99999\n",
    env: false,
  },
  {
    host: "hostEvents:\n  pre-start:\n    - echo container\n",
    hostPath: ["hostEvents", "pre-start", 0],
    router: "  httpPort: 8080\n",
    env: true,
  },
  { host: "hostEvents: 42\n", hostPath: ["hostEvents"], router: "  httpPort: 99999\n", env: false },
])("aggregates $host with router issues when env is $env", async ({ host, hostPath, router, env }) => {
  // Given independently invalid host events and a file or environment port.
  await writeFile(join(root, "config.yml"), `${host}router:\n${router}`);
  if (env) process.env.LANDO_ROUTER_HTTP_PORT = "99999";
  // When all global configuration is validated.
  const result = await load();
  // Then one error reports both sources without duplicate host-event issues.
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure).toBeInstanceOf(ConfigError);
  expect(result.failure.issues?.map((issue) => issue.path)).toEqual([hostPath, ["router", "httpPort"]]);
  expect(result.failure.message).toContain("2 validation issues.");
  expect(result.failure.remediation).toContain("Edit hostEvents");
  expect(result.failure.remediation).toContain(env ? "environment override" : "lando config unset");
  if (env) expect(result.failure.remediation).not.toContain("lando config set");
});

test("config file decoding attributes invalid host events to the owning file", () => {
  // Given an invalid host-only event and its owning config path.
  const file = join(root, "config.yml");
  // When the file candidate is decoded.
  const result = decodeGlobalConfigFile({ hostEvents: { "pre-start": ["echo container"] } }, file);
  // Then the tagged error retains its field path and file provenance.
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure).toBeInstanceOf(ConfigError);
  expect(result.failure).toMatchObject({
    path: file,
    issues: [
      {
        path: ["hostEvents", "pre-start", 0],
        message: expect.any(String),
        source: { layer: "config-file", file, path: ["hostEvents", "pre-start", 0] },
      },
    ],
  });
});

test("retains specific expected-value diagnostics without rejected values", () => {
  // Given independent type and range errors carrying a secret value.
  const input = {
    router: { httpPort: 99999 },
    serviceDefaults: { environment: { TOKEN: ["opaque-canary-schema"] } },
  };
  // When the candidate is decoded.
  const result = decodeGlobalConfigFile(input, join(root, "config.yml"));
  // Then useful schema expectations survive but actual values never do.
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure.issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: ["router", "httpPort"],
        message: expect.stringContaining("between 1 and 65535"),
      }),
      expect.objectContaining({
        path: ["serviceDefaults", "environment", "TOKEN"],
        message: expect.stringContaining("Expected string"),
      }),
    ]),
  );
  expect(JSON.stringify(result.failure)).not.toContain("opaque-canary-schema");
  expect(result.failure.remediation).toContain("<value>`. Run");
});

test("tells the author to remove or rename an invalid registry name, not change its value", () => {
  const file = join(root, "config.yml");
  const result = decodeGlobalConfigFile({ registryMirrors: { "index.docker.io": ["mirror.gcr.io"] } }, file);

  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure.issues).toMatchObject([
    {
      kind: "key-name",
      path: ["registryMirrors", "index.docker.io"],
      message: expect.stringContaining("Write docker.io for Docker Hub"),
      suggestion: expect.stringContaining("lando config unset"),
      source: { layer: "config-file", file },
    },
  ]);
  expect(result.failure.issues?.[0]?.suggestion).not.toContain("lando config set");
  expect(result.failure.remediation).not.toContain("lando config set");
});

test.each([
  {
    kind: "key-name",
    entry: "  index.docker.io: *m",
    path: ["registryMirrors", "index.docker.io"],
    selector: 'registryMirrors["index.docker.io"]',
  },
  {
    kind: "unexpected",
    entry: "unknownThing: *m",
    path: ["unknownThing"],
    selector: "unknownThing",
  },
])(
  "directs $kind repair to the invalid key, not its value anchor",
  async ({ kind, entry, path, selector }) => {
    const file = join(root, "config.yml");
    await writeFile(file, `registryMirrors:\n  docker.io: &m [mirror.gcr.io]\n${entry}\n`);
    const stack = readGlobalConfigSources({
      env: {},
      rootOverrides: { userConfRoot: root },
      sources: { user: true, env: false },
    });

    const result = decodeGlobalConfigSources(stack, { excessKeys: "error" });

    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") return;
    const repair = `Rename or remove ${selector} at line 3 of ${file}`;
    expect(result.failure.issues).toMatchObject([
      {
        kind,
        path,
        source: { layer: "config-file", file, path },
        suggestion: expect.stringContaining(repair),
      },
    ]);
    expect(result.failure.issues?.[0]?.suggestion).not.toContain("lando config unset");
    expect(result.failure.remediation).toContain(repair);
    if (kind === "key-name") expect(result.failure.remediation).not.toContain("lando config unset");
  },
);

test("attributes unknown notify command ids and suggests the closest registered id", () => {
  // Given a misspelled id in an environment-authored notification allowlist.
  const variable = "LANDO_CONFIG__NOTIFY__COMMANDS";
  // When the complete config decoder validates membership.
  const result = decodeGlobalConfigSources(
    [
      {
        layer: "env",
        tree: { notify: { commands: ["app:strat"] } },
        variables: new Map([[JSON.stringify(["notify", "commands"]), variable]]),
        rejected: [],
      },
    ],
    { excessKeys: "error", commandIds: new Set(["app:start", "example:release"]) },
  );
  // Then validation reports a sourced array issue with a useful repair suggestion.
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure.issues).toMatchObject([
    {
      path: ["notify", "commands", 0],
      source: { layer: "env", variable },
      suggestion: expect.stringContaining("app:start"),
    },
  ]);
});

test("accepts plugin-contributed notify command ids", () => {
  // Given a command catalog that includes an enabled global plugin.
  const commandIds = new Set(["app:start", "example:release"]);
  // When decoding a notification policy targeting that plugin.
  const result = decodeGlobalConfigFile({ notify: { commands: ["example:release"] } }, "/config.yml", {
    commandIds,
  });
  // Then it is valid before subscriber bootstrap.
  expect(result._tag).toBe("Success");
});

test("authoring validation accepts only built-in and plugin ids as global alias targets", () => {
  // Given a target catalog of built-in and plugin ids; an app task id is in no global catalog.
  const aliasTargetIds = new Set(["app:start", "meta:version", "db:export"]);
  const commandAliases = { custom: { up: "app:start", dump: "db:export", hi: "app:greet" } };
  const stack = [{ layer: "config-file", file: "/config.yml", tree: { commandAliases } }] as const;
  // When authoring and runtime decoders read the same policy
  const authored = decodeGlobalConfigSources(stack, { excessKeys: "error", aliasTargetIds });
  const runtime = decodeGlobalConfigSources(stack, { excessKeys: "warn", aliasTargetIds });
  // Then authoring reports the task target at its alias, and runtime config loading still succeeds.
  expect(authored._tag).toBe("Failure");
  if (authored._tag !== "Failure") return;
  expect(authored.failure.issues?.map((issue) => issue.path)).toEqual([["commandAliases", "custom", "hi"]]);
  expect(runtime._tag).toBe("Success");
});

test("authoring validation refuses a global policy that remaps or disables a reserved name or fixed alias", () => {
  // Given reserved names and fixed aliases under custom (with valid targets) and under disabled,
  // beside ordinary entries
  const aliasTargetIds = new Set(["app:start", "app:destroy", "meta:version"]);
  const builtInAliases = [
    ["start", "app:start"],
    ["destroy", "app:destroy"],
    ["version", "meta:version"],
  ] as const;
  const commandAliases = {
    custom: { up: "app:start", scratch: "meta:version", start: "meta:version" },
    excludes: ["version", "init", "destroy"],
  };
  const stack = [{ layer: "config-file", file: "/config.yml", tree: { commandAliases } }] as const;
  // When
  const authored = decodeGlobalConfigSources(stack, { excessKeys: "error", aliasTargetIds, builtInAliases });
  // Then only the reserved and fixed entries are issues
  expect(authored._tag).toBe("Failure");
  if (authored._tag !== "Failure") return;
  expect(authored.failure.issues?.map((issue) => issue.path)).toEqual([
    ["commandAliases", "custom", "scratch"],
    ["commandAliases", "custom", "start"],
    ["commandAliases", "excludes", 1],
    ["commandAliases", "excludes", 2],
  ]);
});

test("strict validation flags hostEvents ${NAME}, which Lando never expands, and :host text Bun Shell can't run", () => {
  // Given a step Bun Shell rejects, one with ${NAME}, and one whose $${NAME} reaches Bun Shell
  const hostEvents = {
    "post-start": [
      { cmd: "echo hi >&2", service: ":host" },
      { cmd: "echo ${NAME}", service: ":host" },
      { cmd: "echo $${NAME}", service: ":host" },
    ],
  };
  // When
  const result = decodeGlobalConfigFile({ hostEvents }, join(root, "config.yml"));
  // Then
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure.issues?.map((issue) => issue.path.join("."))).toEqual([
    "hostEvents.post-start.0.cmd",
    "hostEvents.post-start.1.cmd",
    "hostEvents.post-start.2.cmd",
  ]);
  expect(result.failure.issues?.[0]?.message).toContain(
    "Column 9: Bun Shell needs an explicit source descriptor in >&2.",
  );
  expect(result.failure.issues?.[1]).toMatchObject({
    message: "Lando does not expand ${NAME} in hostEvents.",
    suggestion:
      "Write $NAME for the host shell to read it when the step runs, or {{ env.NAME }} for your host's value when Lando plans the app. Edit hostEvents in config.yml directly or use `lando config edit`.",
  });
});

test("strict validation flags ${NAME} forms and unreadable expressions in every hostEvents step", () => {
  // Given a container string step, a :host step with an operator form, and an unreadable expression
  const hostEvents = {
    "post-stop": ["echo ${HOME}"],
    "pre-start": [
      { cmd: "echo ${TAG:-latest}", service: ":host" },
      { cmd: "echo {{ env.USER", service: ":host" },
    ],
  };
  // When
  const issues = hostEventsShellConfigError(hostEvents, join(root, "config.yml"))?.issues ?? [];
  // Then
  expect(issues.map((issue) => [issue.path.join("."), issue.message, issue.suggestion])).toEqual([
    [
      "hostEvents.post-stop.0",
      "Lando does not expand ${HOME} in hostEvents.",
      "Write $HOME for the service shell to read it when the step runs, or {{ env.HOME }} for your host's value when Lando plans the app.",
    ],
    [
      "hostEvents.pre-start.0.cmd",
      "Lando does not expand ${TAG...} in hostEvents.",
      "Write $TAG for the host shell to read it when the step runs, or {{ default(env.TAG, 'fallback') }} for your host's value when Lando plans the app.",
    ],
    [
      "hostEvents.pre-start.1.cmd",
      "Unterminated interpolation expression.",
      "Fix the {{ }} expression, or write {{{{ to keep {{ as text.",
    ],
  ]);
});

test("strict validation admits a public service URL only in a hostEvents command", () => {
  // Given a URL read in a command, in a step target, and through a computed service name
  const hostEvents = {
    "post-start": [
      { cmd: "curl {{ services.web.url }}", service: ":host" },
      { cmd: "true", service: "{{ services.web.url }}" },
      { cmd: "curl {{ services[env.SERVICE].url }}", service: ":host" },
    ],
  };
  // When
  const issues = hostEventsShellConfigError(hostEvents, join(root, "config.yml"))?.issues ?? [];
  // Then
  expect(issues.map((issue) => [issue.path.join("."), issue.message])).toEqual([
    [
      "hostEvents.post-start.1.service",
      "services.web.url is not supported at hostEvents.post-start.1.service.",
    ],
    [
      "hostEvents.post-start.2.cmd",
      "A services read with a computed service name is not supported at hostEvents.post-start.2.cmd.",
    ],
  ]);
});

test("runtime config decoding ignores hostEvents host-shell findings so other commands keep working", () => {
  // Given
  const tree = { hostEvents: { "pre-start": [{ cmd: "echo hi >&2", service: ":host" }] } };
  // When
  const result = decodeGlobalConfigSources([{ layer: "config-file", file: join(root, "config.yml"), tree }], {
    excessKeys: "warn",
  });
  // Then
  expect(result._tag).toBe("Success");
});

test("hostEventsShellConfigError gives doctor the same finding config validate reports", () => {
  // Given
  const file = join(root, "config.yml");
  // When
  const error = hostEventsShellConfigError({ "pre-start": [{ cmd: "echo hi >&2", service: ":host" }] }, file);
  const clean = hostEventsShellConfigError(
    { "pre-start": [{ cmd: "echo hi 1>&2", service: ":host" }] },
    file,
  );
  // Then
  expect(error).toBeInstanceOf(ConfigError);
  expect(error?.issues?.map((issue) => issue.path.join("."))).toEqual(["hostEvents.pre-start.0.cmd"]);
  expect(clean).toBeUndefined();
});
