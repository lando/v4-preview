import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { mergeValuesWithOrigins } from "@lando/sdk/landofile";
import { LandofileShape } from "@lando/sdk/schema";
import {
  type ProjectHostInventoryInput,
  inspectOfflineProjectHostAccess,
  inventoryProjectHostAccess,
} from "../src/project-host-inventory.ts";
import { authoredDocumentFrom } from "../src/provenance.ts";

const authored = (
  value: Record<string, unknown>,
  file = ".lando.yml",
  layer: "canonical" | "local" = "canonical",
) => authoredDocumentFrom(value, { file, layer, path: [] });

const canonicalAppRoot = resolve("/fixture/project");

const inventory = (
  input: Pick<ProjectHostInventoryInput, "document"> & Partial<Omit<ProjectHostInventoryInput, "document">>,
) =>
  inventoryProjectHostAccess({
    identity: "fixture-snapshot",
    evidence: { identity: "fixture-snapshot", acquisition: "complete", validation: "complete" },
    layers: [],
    scripts: [],
    outsideFiles: new Map(),
    unavailable: [],
    ...input,
  });
const inspect = (...args: Parameters<typeof inventory>) => inventory(...args).items;
const observation = (path: readonly (number | string)[], source: string | null) =>
  [
    JSON.stringify(path),
    source === null
      ? { selection: "inactive" as const }
      : { selection: "effective" as const, canonicalSource: resolve(source) },
  ] as const;

describe("project host inventory", () => {
  test.each([
    ["cmd with malformed vars", {}, { service: ":host", cmd: "echo ok", vars: "bad" }, true],
    [
      "cmd with inherited host target",
      { service: ":host", env: "bad" },
      { cmd: ["echo", "ok"], vars: { invalid: [] } },
      true,
    ],
    [
      "host step with malformed env and sibling command",
      {},
      { service: "web", cmds: [{ cmd: "echo ok", service: ":host", env: "bad" }, { cmd: 42 }] },
      true,
    ],
    [
      "shell variable with malformed env and sibling variable",
      {},
      { service: "web", vars: { capture: { sh: "echo ok", service: ":host", env: "bad" }, invalid: [] } },
      true,
    ],
    ["disabled host task", {}, { disabled: true, service: ":host", cmd: "echo ok", vars: "bad" }, false],
    ["host selector without a valid command", {}, { service: ":host", cmd: 42 }, false],
    ["invalid task selector", { service: ":host" }, { service: false, cmd: "echo ok", env: "bad" }, false],
    [
      "invalid step selector",
      { service: ":host" },
      { cmds: [{ cmd: "echo ok", service: null, env: "bad" }] },
      false,
    ],
    [
      "explicit container step",
      { service: ":host", env: "bad" },
      { cmds: [{ cmd: "echo ok", service: "web" }], vars: "bad" },
      false,
    ],
    [
      "illegal shell variable in defaults",
      { vars: { capture: { sh: "echo ok", service: ":host" } } },
      { cmd: "echo ok", service: "web" },
      false,
    ],
  ] as const)(
    "keeps offline host evidence separate from dispatch: %s",
    (_, defaults, deploy, reachesHost) => {
      const inspection = inspectOfflineProjectHostAccess({
        identity: "fixture-snapshot",
        document: authored({
          toolingDefaults: defaults,
          tooling: { deploy },
          events: { "post-start": [{ task: "deploy" }] },
        }),
        layers: [],
        scripts: [],
        outsideFiles: new Map(),
        unavailable: [],
      });
      expect(inspection.opaquePaths).toContainEqual(["tooling", "deploy"]);
      expect(inspection.unconfirmedGrants).toEqual(reachesHost ? [] : [["tooling", "deploy"]]);
      expect(inspection.items.filter(({ kind }) => kind === "event-command")).toEqual([]);
    },
  );

  test("finds project host commands, inherited selectors and deferred events without exposing payloads", () => {
    const sentinel = "fixture-payload";
    const items = inspect({
      document: authored({
        toolingDefaults: { service: ":host" },
        tooling: {
          shorthand: sentinel,
          argv: { cmd: [sentinel] },
          chain: { cmds: [sentinel, { cmd: sentinel, service: "app" }] },
          mixed: {
            service: "app",
            cmds: [{ cmd: sentinel, service: ":host" }, sentinel],
            vars: { computed: { sh: sentinel, service: ":host" }, literal: ":host" },
          },
          computed: { cmd: sentinel, vars: { inherited: { sh: sentinel } } },
          flag: { service: ":target", cmd: sentinel, flags: { target: {} } },
          disabled: { cmd: sentinel, service: ":host", disabled: true, wrapper: true, arguments: false },
        },
        events: {
          "pre-start": [
            sentinel,
            { cmd: sentinel, service: ":host", if: false },
            { defer: sentinel, service: ":host" },
            { cmd: sentinel, service: ":host", for: { matrix: { example: [] } } },
          ],
        },
        services: { app: { readiness: { target: "host", command: [sentinel] } } },
        hostEvents: { "pre-start": [{ cmd: sentinel, service: ":host" }] },
      }),
    });
    expect(items.map(({ kind, path }) => [kind, path])).toEqual([
      ["tooling-command", ["tooling", "shorthand"]],
      ["tooling-command", ["tooling", "argv", "cmd"]],
      ["tooling-command", ["tooling", "chain", "cmds", 0]],
      ["tooling-command", ["tooling", "mixed", "cmds", 0, "cmd"]],
      ["tooling-var", ["tooling", "mixed", "vars", "computed", "sh"]],
      ["tooling-command", ["tooling", "computed", "cmd"]],
      ["tooling-var", ["tooling", "computed", "vars", "inherited", "sh"]],
      ["tooling-command", ["tooling", "disabled", "cmd"]],
      ["event-command", ["events", "pre-start", 1, "cmd"]],
      ["event-command", ["events", "pre-start", 2, "defer"]],
      ["event-command", ["events", "pre-start", 3, "cmd"]],
      ["readiness-command", ["services", "app", "readiness", "command"]],
    ]);
    expect(items.filter(({ status }) => status === "declared").map(({ path }) => path)).toEqual([
      ["tooling", "disabled", "cmd"],
      ["events", "pre-start", 1, "cmd"],
      ["events", "pre-start", 3, "cmd"],
    ]);
    expect(items[0]?.related?.[0]?.source.path).toEqual(["toolingDefaults", "service"]);
    expect(JSON.stringify(items)).not.toContain(sentinel);
  });

  describe("event steps", () => {
    const declared = {
      toolingDefaults: { service: "web" },
      tooling: {
        contained: "fixture-data",
        host: { service: ":host", cmd: "fixture-data" },
        mixed: { cmds: ["fixture-data", { cmd: "fixture-data", service: ":host" }] },
        computed: { cmd: "fixture-data", vars: { value: { sh: "fixture-data", service: ":host" } } },
        disabled: { service: ":host", cmd: "fixture-data", disabled: true },
        hooked: "fixture-data",
        relayed: "fixture-data",
        looped: "fixture-data",
        selected: { service: "{{ flags.target }}", cmd: "fixture-data" },
        prefixed: { service: "web-{{ flags.id }}", cmd: "fixture-data" },
      },
      events: {
        "pre-hooked": [{ cmd: "fixture-data", service: ":host" }],
        "post-relayed": [{ lando: "app:hooked" }],
        "pre-looped": [{ lando: "app:looped" }],
        "pre-from-a-service-type": [{ cmd: "fixture-data", service: ":host" }],
        "post-contained": [{ cmd: "fixture-data", service: ":host", if: false }],
      },
    };
    const step = (entry: unknown) =>
      inspect({
        document: authored({
          ...declared,
          events: { ...declared.events, "post-start": [entry] },
        }),
        scripts: [{ path: "/fixture/project/.lando/scripts/db/reset.bun.sh" }],
      })
        .filter(({ path }) => path[1] === "post-start")
        .map(({ kind, status, path }) => [kind, status, path.at(-1)]);

    test.each([
      [{ cmd: "fixture-data", service: ":host" }, "effective", "cmd"],
      [{ task: "host" }, "effective", "task"],
      [{ task: "mixed" }, "effective", "task"],
      [{ task: "computed" }, "effective", "task"],
      [{ task: "db:reset" }, "effective", "task"],
      [{ task: "app:db:reset" }, "effective", "task"],
      [{ task: "host", defer: true }, "effective", "task"],
      [{ task: "host", for: ["a"] }, "effective", "task"],
      [{ task: "host", if: "{{ event.ready }}" }, "effective", "task"],
      [{ task: "host", if: false }, "declared", "task"],
      [{ task: "host", for: [] }, "declared", "task"],
      [{ lando: "app:host" }, "effective", "lando"],
      [{ lando: "app:db:reset" }, "effective", "lando"],
      [{ lando: "app:hooked" }, "effective", "lando"],
      [{ lando: "app:relayed" }, "effective", "lando"],
      [{ lando: "meta:bun", raw: ["fixture-data"] }, "effective", "lando"],
      [{ lando: "meta:x", args: { spec: "fixture-data" } }, "effective", "lando"],
      [{ lando: "app:trust" }, "effective", "lando"],
      [{ lando: "app:from-a-service-type" }, "effective", "lando"],
      [{ lando: "meta:plugin:test" }, "effective", "lando"],
      [{ lando: "meta:plugin:link", args: { path: "/fixture" } }, "effective", "lando"],
      [{ lando: "meta:plugin:trust-authoring-root", args: { path: "/fixture" } }, "effective", "lando"],
      [{ lando: "app:config:edit", flags: { editor: "./fixture" } }, "effective", "lando"],
      [{ lando: "app:config", args: { subcommand: "edit" } }, "effective", "lando"],
      [{ lando: "app:config", raw: ["edit"] }, "effective", "lando"],
      [{ lando: "meta:config", args: { subcommand: "set" } }, "effective", "lando"],
      [{ lando: "app:share", flags: { target: "http://127.0.0.1:9000" } }, "effective", "lando"],
      [{ lando: "apps:scratch:run", flags: { trust: true } }, "effective", "lando"],
      [{ lando: "meta:doctor", flags: { fix: "{{ event.fix }}" } }, "effective", "lando"],
      [{ lando: "third-party:deploy" }, "effective", "lando"],
    ] as const)("%j reaches the host", (entry, status, field) => {
      expect(step(entry)).toEqual([["event-command", status, field]]);
    });

    test.each([
      "fixture-data",
      { cmd: "fixture-data", service: "web" },
      { task: "contained" },
      { task: "disabled" },
      { task: "prefixed" },
      { task: "hooked" },
      { task: "app:host" },
      { task: "from-a-service-type" },
      { lando: "app:another-service-type-task" },
      { lando: "app:exec", raw: ["fixture-data"] },
      { lando: "app:rebuild" },
      { lando: "app:share" },
      { lando: "apps:scratch:run", flags: { trust: false } },
      { lando: "meta:config", args: { subcommand: "get" } },
      { lando: "db:snapshot" },
      { lando: "not-a-command" },
      { lando: "app:contained" },
      { lando: "app:disabled" },
      { lando: "app:looped" },
      { lando: "app:config" },
      { cmd: "fixture-data", service: "{{ event.name }}" },
      { defer: "fixture-data", service: "{{ item }}", for: ["web", "db"] },
      { cmd: "fixture-data", service: "{{ item == 'a' ? env.TARGET : 'web' }}", for: ["a"] },
    ])("%j stays off the host", (entry) => {
      expect(step(entry)).toEqual([]);
    });

    test.each([
      [{ task: "selected" }, "task"],
      [{ task: "{{ event.name }}" }, "task"],
      [{ lando: "app:{{ event.name }}" }, "lando"],
      [{ cmd: "fixture-data", service: "{{ ':host' }}" }, "service"],
      [{ defer: "fixture-data", service: "{{ env.TARGET }}" }, "service"],
      [{ cmd: "fixture-data", service: "${TARGET}" }, "service"],
      [{ cmd: "fixture-data", service: ":{{ app.name }}" }, "service"],
    ])("%j is unresolved", (entry, field) => {
      expect(step(entry)).toEqual([["unavailable-authority", "unresolved", field]]);
    });
  });

  test("keeps both sources when an overlay supplies the host selector for a retained command", () => {
    const base = authored(
      { tooling: { task: { cmd: "fixture-data" }, removed: { cmds: ["fixture-data"], service: ":host" } } },
      "fragment.yml",
    );
    const upper = authored(
      { tooling: { task: { service: ":host" }, removed: false } },
      ".lando.local.yml",
      "local",
    );
    const merged = mergeValuesWithOrigins(
      LandofileShape,
      { value: base.value, origins: base.provenance.origins },
      { value: upper.value, origins: upper.provenance.origins },
    );
    expect(
      inspect({
        document: {
          value: merged.value as Record<string, unknown>,
          provenance: { ...base.provenance, origins: merged.origins },
        },
      }),
    ).toEqual([
      {
        kind: "tooling-command",
        status: "effective",
        path: ["tooling", "task", "cmd"],
        source: { file: "fragment.yml", layer: "canonical", path: ["tooling", "task", "cmd"] },
        related: [
          {
            path: ["tooling", "task", "service"],
            source: { file: ".lando.local.yml", layer: "local", path: ["tooling", "task", "service"] },
          },
        ],
      },
    ]);
  });

  test("requires physical bind evidence and distinguishes named volumes, tmpfs, and project contents", () => {
    const document = authored({
      configs: { fixture: { file: "./config-link" }, unused: { file: "/other/unused" } },
      services: {
        app: {
          mounts: [
            "./src:/src:ro",
            { source: "./link", target: "/data", readOnly: true },
            { type: "tmpfs", target: "/scratch" },
            { type: "volume", source: "named", target: "/named" },
            "./new:/new",
            { source: "./tree", target: "/tree", includes: ["cache/example"], excludes: ["cache"] },
          ],
          volumes: ["appdata:/data", "/anon", { source: "../adjacent", target: "/compose" }],
          configs: [{ source: "fixture", target: "/src" }],
        },
      },
    });
    const items = inspect({
      document,
      evidence: {
        identity: "fixture-snapshot",
        acquisition: "complete",
        validation: "complete",
        binds: {
          canonicalAppRoot,
          observations: new Map([
            observation(["services", "app", "mounts", 0], "/fixture/project/src"),
            observation(["services", "app", "mounts", 1], "/fixture/project-other/data"),
            observation(["services", "app", "mounts", 5], "/fixture/project/tree"),
            observation(["services", "app", "mounts", 5, "includes", 0], "/fixture/outside"),
            observation(["services", "app", "volumes", 2], "/fixture/adjacent"),
            observation(["services", "app", "configs", 0], null),
          ]),
        },
      },
    });
    expect(items.map(({ kind, status, path }) => [kind, status, path])).toEqual([
      ["bind-mount", "effective", ["services", "app", "mounts", 1]],
      ["bind-mount", "unresolved", ["services", "app", "mounts", 4]],
      ["bind-mount", "effective", ["services", "app", "mounts", 5, "includes", 0]],
      ["bind-mount", "effective", ["services", "app", "volumes", 2]],
      ["bind-mount", "declared", ["services", "app", "configs", 0]],
    ]);
    expect(items.at(-1)?.related?.[0]?.source.path).toEqual(["configs", "fixture", "file"]);
    expect(inspect({ document }).every((item) => item.status === "unresolved")).toBe(true);
  });

  test("reports secrets read from host files outside the project, and none that read no file", () => {
    const document = authored({
      secrets: {
        inside: { file: "./token" },
        outside: { file: "~/token" },
        content: { content: "${secret:TOKEN}" },
        variable: { environment: "TOKEN" },
        unused: { file: "/other/unused" },
      },
      services: {
        app: {
          secrets: [
            "inside",
            { source: "outside" },
            "content",
            "variable",
            "undeclared",
            "${secret:outside}",
            "{{ secrets.outside }}",
            "{{ env.SECRET_NAME }}",
          ],
        },
        builder: {
          build: {
            secrets: [
              "inside",
              "outside",
              "content",
              { source: "${secret:op://team/npm/token}", target: "npm" },
              { source: "{{ secrets['op://team/npm/token'] }}", target: "other" },
            ],
            artifact: "true",
          },
        },
      },
    });
    const items = inspect({
      document,
      evidence: {
        identity: "fixture-snapshot",
        acquisition: "complete",
        validation: "complete",
        binds: {
          canonicalAppRoot,
          observations: new Map([
            observation(["services", "app", "secrets", 0], "/fixture/project/token"),
            observation(["services", "app", "secrets", 1], "/fixture/home/token"),
            observation(["services", "builder", "build", "secrets", 0], "/fixture/project/token"),
            observation(["services", "builder", "build", "secrets", 1], "/fixture/home/token"),
          ]),
        },
      },
    });
    expect(items.map(({ kind, status, path }) => [kind, status, path])).toEqual([
      ["secret-file", "effective", ["services", "app", "secrets", 1]],
      ["secret-file", "unresolved", ["services", "app", "secrets", 4]],
      ["secret-file", "unresolved", ["services", "app", "secrets", 7]],
      ["secret-file", "effective", ["services", "builder", "build", "secrets", 1]],
    ]);
    expect(items[0]?.related?.[0]?.source.path).toEqual(["secrets", "outside", "file"]);
  });

  test("text written in the Landofile exposes no host item", () => {
    const items = inspect({
      document: authored({
        configs: { text: { content: "hello" }, both: { content: "hello", file: "/host/file" } },
        services: {
          app: {
            mounts: [{ type: "inline", target: "/etc/a", content: "hello" }],
            configs: ["text", { source: "both", target: "/both" }],
          },
        },
      }),
    });
    expect(items.map(({ kind, path }) => [kind, path])).toEqual([
      ["bind-mount", ["services", "app", "configs", 1]],
    ]);
  });

  test("reports non-exempt authority even for a contained project and inert files", () => {
    const items = inspect({
      document: authored({
        services: {
          app: {
            privileged: "YeS",
            cap_add: ["EXAMPLE"],
            devices: ["fixture-device"],
            security_opt: ["fixture-setting"],
            gpus: "all",
            deploy: { resources: { reservations: { devices: [{ capabilities: ["fixture"] }] } } },
          },
        },
        sshAgent: { mode: "host", socket: "fixture-agent-address" },
        gpgAgent: { forward: true },
        agent: {
          sandboxes: { example: { mount: "ro", egress: { credentials: [{ secret: "fixture-reference" }] } } },
        },
      }),
      layers: [{ filePath: ".lando.base.ts", basename: ".lando.base", layer: "base", order: 0 }],
      scripts: [{ path: ".lando/scripts/nested/example.bun.sh" }],
      unavailable: [
        { path: ["includes", 0], source: { file: ".lando.yml", path: ["includes", 0], layer: "canonical" } },
      ],
    });
    expect(items.map(({ kind }) => kind)).toEqual([
      "container-security",
      "container-security",
      "container-security",
      "container-security",
      "container-security",
      "container-security",
      "agent-forwarding",
      "agent-forwarding",
      "agent-sandbox",
      "typescript",
      "script",
      "unavailable-authority",
    ]);
    expect(items.find(({ kind }) => kind === "agent-sandbox")?.related?.map(({ path }) => path)).toEqual([
      ["agent", "sandboxes", "example", "mount"],
      ["agent", "sandboxes", "example", "egress", "credentials", 0, "secret"],
    ]);
    expect(JSON.stringify(items)).not.toContain("fixture-reference");
    expect(JSON.stringify(items)).not.toContain("fixture-agent-address");
  });

  test.each([
    ["cap_drop", ["ALL"]],
    ["security_opt", ["no-new-privileges"]],
    ["security_opt", "no-new-privileges:true"],
    ["security_opt", ["no-new-privileges=true"]],
    ["read_only", true],
    ["sysctls", { "net.core.somaxconn": 1024 }],
    ["group_add", ["video"]],
    ["logging", { options: { "max-size": "10m", "max-file": 3, tag: "web" } }],
    ["logging", { driver: "journald", options: { mode: "non-blocking", "max-buffer-size": "4m" } }],
    ["logging", { driver: "none" }],
  ])("%s: %j needs no approval", (setting, value) => {
    expect(inspect({ document: authored({ services: { app: { [setting]: value } } }) })).toEqual([]);
  });

  test.each([
    ["security_opt", ["no-new-privileges:false"]],
    ["security_opt", ["no-new-privileges:true", "label=disable"]],
    ["security_opt", ["apparmor=unconfined"]],
    ["security_opt", ["NO-NEW-PRIVILEGES"]],
    ["logging", { driver: "syslog" }],
    ["logging", { driver: "fluentd", options: { "fluentd-address": "example.test:24224" } }],
    ["logging", { options: { "syslog-address": "udp://example.test" } }],
    // Podman reads the name in any case, and takes a driver from the options too.
    ["logging", { options: { driver: "journald" } }],
    ["logging", { options: { "Max-Size": "10m" } }],
    ["logging", { driver: "{{ env.DRIVER }}" }],
  ])("%s: %j needs an approval", (setting, value) => {
    expect(
      inspect({ document: authored({ services: { app: { [setting]: value } } }) }).map(
        ({ kind, status, path }) => [kind, status, path],
      ),
    ).toEqual([["container-security", "effective", ["services", "app", setting]]]);
  });

  test("names the setting that limits added powers", () => {
    const [item] = inspect({
      document: authored({ services: { app: { cap_add: ["ALL"], cap_drop: ["SYS_ADMIN"] } } }),
    });
    expect(item?.path).toEqual(["services", "app", "cap_add"]);
    expect(item?.related?.map(({ path }) => path)).toEqual([["services", "app", "cap_drop"]]);
  });

  test("reports env files and build contexts outside the project where each is written", () => {
    const document = authored({
      serviceDefaults: { env_file: "../shared.env" },
      services: {
        app: { env_file: [".env", "../creds.env", "{{ env.HOME }}/x.env"], build: "../context" },
        api: { env_file: "/outside/api.env", build: { context: "./api", dockerfile: "Dockerfile" } },
        worker: { build: { dockerfile_inline: "FROM scratch" } },
        web: { build: { context: "{{ env.CONTEXT }}" } },
      },
    });
    const items = inspect({
      document,
      evidence: {
        identity: "fixture-snapshot",
        acquisition: "complete",
        validation: "complete",
        binds: {
          canonicalAppRoot,
          observations: new Map([
            observation(["services", "app", "env_file", 0], "/fixture/project/.env"),
            observation(["services", "app", "env_file", 1], "/fixture/creds.env"),
            observation(["services", "app", "build"], "/fixture/context"),
            observation(["services", "api", "env_file"], "/outside/api.env"),
            observation(["services", "api", "build", "context"], "/fixture/project/api"),
            observation(["serviceDefaults", "env_file"], "/fixture/shared.env"),
          ]),
        },
      },
    });
    expect(items.map(({ kind, status, path }) => [kind, status, path])).toEqual([
      ["build-context", "effective", ["services", "app", "build"]],
      ["env-file", "effective", ["services", "app", "env_file", 1]],
      ["env-file", "unresolved", ["services", "app", "env_file", 2]],
      ["env-file", "effective", ["services", "api", "env_file"]],
      ["build-context", "unresolved", ["services", "web", "build", "context"]],
      ["env-file", "effective", ["serviceDefaults", "env_file"]],
    ]);
  });

  test("a missing or stale evidence identity never produces a complete empty scan", () => {
    const document = authored({});
    for (const evidence of [
      undefined,
      { identity: "old", acquisition: "complete" as const, validation: "complete" as const },
    ]) {
      expect(inventory({ document, evidence })).toEqual({
        identity: "fixture-snapshot",
        completeness: "incomplete",
        gaps: ["snapshot-evidence"],
        items: [],
      });
    }
    expect(inventory({ document })).toMatchObject({ completeness: "complete", gaps: [], items: [] });
  });

  test("stale and partial evidence cannot exempt a bind or resolve inherited authority", () => {
    const document = authored({
      services: { app: { mounts: ["./content:/data"] } },
      sshAgent: { socket: "fixture-data" },
      agent: { defaultProvider: "fixture-provider", sandboxes: { example: { mount: "ro" } } },
    });
    const evidence = {
      identity: "old",
      acquisition: "complete",
      validation: "complete",
      binds: {
        canonicalAppRoot,
        observations: new Map([observation(["services", "app", "mounts", 0], "/fixture/project/content")]),
      },
      agentForwarding: { ssh: "effective" },
      sandboxes: new Map([["example", "effective" as const]]),
    } as const;
    expect(inventory({ document, evidence })).toMatchObject({
      completeness: "incomplete",
      gaps: ["snapshot-evidence", "unresolved-authority"],
      items: [{ status: "unresolved" }, { status: "unresolved" }, { status: "unresolved" }],
    });
    expect(inventory({ document, evidence: { ...evidence, identity: "fixture-snapshot" } })).toMatchObject({
      completeness: "complete",
      gaps: [],
      items: [
        { kind: "agent-forwarding", status: "effective" },
        {
          kind: "agent-sandbox",
          status: "effective",
          related: [
            { path: ["agent", "sandboxes", "example", "mount"] },
            { path: ["agent", "defaultProvider"] },
          ],
        },
      ],
    });
    expect(
      inventory({
        document,
        evidence: { ...evidence, identity: "fixture-snapshot", validation: "incomplete" },
      }),
    ).toMatchObject({
      completeness: "incomplete",
      gaps: ["validation", "unresolved-authority"],
      items: [{ status: "unresolved" }, { status: "unresolved" }, { status: "unresolved" }],
    });
  });

  test("explicit gaps invalidate earlier observations but retain known TypeScript and script presence", () => {
    const path = ["services", "app", "mounts", 0];
    const result = inventory({
      document: authored({ services: { app: { mounts: ["./content:/data"] } } }),
      evidence: {
        identity: "fixture-snapshot",
        acquisition: "complete",
        validation: "complete",
        binds: { canonicalAppRoot, observations: new Map([observation(path, "/fixture/project/content")]) },
      },
      layers: [{ filePath: ".lando.ts", basename: ".lando", layer: "canonical", order: 3 }],
      scripts: [{ path: ".lando/scripts/example.bun.sh" }],
      unavailable: [
        { path: ["includes", 0], source: { file: ".lando.yml", path: ["includes", 0], layer: "canonical" } },
      ],
    });
    expect(result).toMatchObject({
      completeness: "incomplete",
      items: [
        { kind: "bind-mount", path, status: "unresolved" },
        { kind: "typescript", status: "effective" },
        { kind: "script", status: "effective" },
        { kind: "unavailable-authority", status: "unresolved" },
      ],
    });
  });

  test("an authored readiness command needs the inherited target and forwarding needs an eligible recipient", () => {
    const document = authored({
      services: { app: { readiness: ["fixture-value"] } },
      gpgAgent: { forward: true },
    });
    expect(inventory({ document })).toMatchObject({
      completeness: "incomplete",
      items: [
        { kind: "readiness-command", status: "unresolved" },
        { kind: "agent-forwarding", status: "unresolved" },
      ],
    });
    const evidence = {
      identity: "fixture-snapshot",
      acquisition: "complete",
      validation: "complete",
    } as const;
    expect(
      inventory({
        document,
        evidence: {
          ...evidence,
          readinessTargets: new Map([["app", "host"]]),
          agentForwarding: { gpg: "inactive" },
        },
      }),
    ).toMatchObject({
      completeness: "complete",
      items: [
        { kind: "readiness-command", path: ["services", "app", "readiness"], status: "effective" },
        { kind: "agent-forwarding", status: "declared" },
      ],
    });
    expect(
      inventory({
        document,
        evidence: {
          ...evidence,
          readinessTargets: new Map([["app", "service"]]),
          agentForwarding: { gpg: "effective" },
        },
      }),
    ).toMatchObject({
      completeness: "complete",
      items: [{ kind: "agent-forwarding", status: "effective" }],
    });
  });

  test("disabled readiness retains the winning authored command location without the payload", () => {
    const payload = "inert-readiness-fixture";
    const result = inventory({
      document: authored(
        {
          services: {
            native: { readiness: { kind: "none", target: "host", command: [payload] } },
            compose: { readiness: { disable: true, test: ["CMD", payload] } },
            marker: { readiness: { test: ["NONE"] } },
            off: { readiness: false },
            active: { readiness: { disable: true, target: "host", command: [payload] } },
          },
        },
        "fixture.local.yml",
        "local",
      ),
    });
    const readiness = (name: string, field: string) => ["services", name, "readiness", field];
    expect(result.completeness).toBe("complete");
    expect(result.items.map(({ path, status, source }) => ({ path, status, source }))).toEqual(
      (
        [
          [readiness("native", "command"), "declared"],
          [readiness("compose", "test"), "declared"],
          [readiness("active", "command"), "effective"],
        ] as const
      ).map(([path, status]) => ({
        path,
        status,
        source: { file: "fixture.local.yml", layer: "local", path },
      })),
    );
    expect(JSON.stringify(result)).not.toContain(payload);
  });

  test("missing or mismatched target evidence leaves the readiness command unresolved", () => {
    const path = ["services", "app", "readiness", "test"];
    const document = authored({ services: { app: { readiness: { test: ["CMD", "inert-fixture"] } } } });
    const evidence = {
      identity: "fixture-snapshot",
      acquisition: "complete",
      validation: "complete",
    } as const;
    for (const candidate of [
      evidence,
      { ...evidence, identity: "different-snapshot", readinessTargets: new Map([["app", "host"]] as const) },
    ]) {
      expect(inventory({ document, evidence: candidate })).toMatchObject({
        completeness: "incomplete",
        items: [{ kind: "readiness-command", path, status: "unresolved" }],
      });
    }
    expect(
      inventory({
        document,
        evidence: {
          ...evidence,
          readinessTargets: new Map([["app", "host"]] as const),
        },
      }),
    ).toMatchObject({
      completeness: "complete",
      items: [{ kind: "readiness-command", path, status: "effective" }],
    });
  });

  test("an inherited host target still rejects a readiness command with a service user", () => {
    expect(
      inventory({
        document: authored({
          services: { app: { readiness: { command: ["fixture-value"], user: "fixture-user" } } },
        }),
        evidence: {
          identity: "fixture-snapshot",
          acquisition: "complete",
          validation: "complete",
          readinessTargets: new Map([["app", "host"]]),
        },
      }),
    ).toMatchObject({
      completeness: "incomplete",
      items: [
        {
          kind: "readiness-command",
          status: "unresolved",
          path: ["services", "app", "readiness", "command"],
        },
      ],
    });
  });

  test("explicit gap inputs contribute only classified locations", () => {
    const unavailable = {
      path: ["includes", 0],
      source: {
        file: ".lando.yml",
        path: ["includes", 0],
        layer: "canonical" as const,
        diagnostic: "fixture-value",
      },
      diagnostic: "fixture-value",
    };
    const result = inventory({ document: authored({}), unavailable: [unavailable] });
    expect(result.completeness).toBe("incomplete");
    expect(JSON.stringify(result.items)).not.toContain("fixture-value");
  });

  test("a failed authority decode stays unresolved", () => {
    expect(
      inventory({
        document: authored({
          tooling: { bad: { service: ":host", cmd: 42 } },
          services: { app: { volumes: [{ type: "bind" }], readiness: { target: "host", command: 42 } } },
        }),
      }),
    ).toMatchObject({
      completeness: "incomplete",
      gaps: ["unresolved-authority"],
      items: [
        { status: "unresolved", path: ["tooling", "bad"] },
        { status: "unresolved", path: ["services", "app", "volumes", 0] },
        { status: "unresolved", path: ["services", "app", "readiness"] },
      ],
    });
  });

  test("ordinary container configuration and explicit managed or disabled agent modes stay quiet", () => {
    expect(
      inspect({
        document: authored({
          tooling: { task: { service: "app", cmd: "fixture-data" } },
          services: { app: { privileged: false, cap_add: [], devices: [], volumes: ["appdata:/data"] } },
          router: { enabled: false, httpPort: 8080 },
          sshAgent: { mode: "managed", socket: "unused" },
          gpgAgent: { forward: false, socket: "unused" },
        }),
      }),
    ).toEqual([]);
    expect(
      inspect({
        document: authored({ sshAgent: { socket: "fixture-address" } }),
      })[0],
    ).toMatchObject({ kind: "agent-forwarding", status: "unresolved", path: ["sshAgent", "socket"] });
  });
});
