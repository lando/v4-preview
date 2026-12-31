import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { type MountPlan, ServiceName, formatValidationIssuePath } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { lintLandofileSnapshot } from "../../src/services/landofile-live.ts";
import * as Planner from "../../src/services/planner.ts";
import { besidesSecretApprovals } from "../approved-secrets.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-authored-inline-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const write = (file: string, lines: readonly string[]) =>
  writeFile(join(root, file), `${lines.join("\n")}\n`);

const plan = async () => {
  const { resolved } = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }));
  if (resolved === undefined) throw new Error("Expected a resolved Landofile");
  return Effect.runPromise(
    planWithCapabilities(resolved, TestRuntimeProvider.capabilities).pipe(
      Effect.provide(Planner.layer.pipe(Layer.provide(Layer.mergeAll(Plugins.layer, BunFileSystem.layer)))),
      Effect.provideService(PathsService, makeLandoPaths()),
    ),
  );
};

const lint = () =>
  Effect.runPromise(
    appConfigLint({ cwd: root }).pipe(
      Effect.map(besidesSecretApprovals),
      Effect.provide(Plugins.layer),
      Effect.provide(BunFileSystem.layer),
    ),
  );

const service = (lines: readonly string[], type = "compose", name = "web") => [
  `  ${name}:`,
  `    type: ${type}`,
  "    image: alpine",
  "    home: false",
  "    appMount: false",
  ...lines.map((line) => `    ${line}`),
];

const mountsAt = async (target: string, name = "web"): Promise<readonly MountPlan[]> =>
  ((await plan()).services[ServiceName.make(name)]?.mounts ?? []).filter((mount) => mount.target === target);

const authored = (content: string, mode = 0o444) => ({
  type: "inline",
  origin: "authored",
  target: "/etc/demo.conf",
  content,
  mode,
  readOnly: true,
});

describe.each(["compose", "lando"])("on a %s service", (type) => {
  test("an inline mount and a config grant plan the same read-only file", async () => {
    await write(".lando.yml", [
      "name: inline",
      "configs:",
      "  demo:",
      "    content: |",
      "      hello",
      "services:",
      ...service(
        ["mounts:", "  - type: inline", "    target: /etc/demo.conf", "    content: |", "      hello"],
        type,
        "mounted",
      ),
      ...service(["configs:", "  - source: demo", "    target: /etc/demo.conf"], type, "granted"),
    ]);
    expect(await mountsAt("/etc/demo.conf", "mounted")).toEqual([authored("hello\n")] as never);
    expect(await mountsAt("/etc/demo.conf", "granted")).toEqual([authored("hello\n")] as never);
    expect((await lint()).valid).toBe(true);
  });
});

test.each([
  ["0555", 0o555],
  ['"0400"', 0o400],
  ["292", 0o444],
])("mode %s means the same on a mount and a grant", async (spelling, mode) => {
  await write(".lando.yml", [
    "name: inline",
    "configs:",
    "  demo:",
    "    content: text",
    "services:",
    ...service(
      [
        "mounts:",
        "  - type: inline",
        "    target: /etc/demo.conf",
        "    content: text",
        `    mode: ${spelling}`,
      ],
      "compose",
      "mounted",
    ),
    ...service(
      ["configs:", "  - source: demo", "    target: /etc/demo.conf", `    mode: ${spelling}`],
      "compose",
      "granted",
    ),
  ]);
  expect(await mountsAt("/etc/demo.conf", "mounted")).toEqual([authored("text", mode)] as never);
  expect(await mountsAt("/etc/demo.conf", "granted")).toEqual([authored("text", mode)] as never);
});

test.each(["0644", "0044", "0", "garbage", "-1", "444"])(
  "mode %s is refused where it is written",
  async (mode) => {
    await write(".lando.yml", [
      "name: inline",
      "configs:",
      "  demo:",
      "    content: text",
      "services:",
      ...service([
        "mounts:",
        "  - type: inline",
        "    target: /etc/a",
        "    content: text",
        `    mode: ${mode}`,
        "configs:",
        "  - source: demo",
        "    target: /etc/b",
      ]),
      ...service(["configs:", "  - source: demo", `    mode: ${mode}`], "compose", "granted"),
    ]);
    const errors = (await lint()).violations.filter(({ severity }) => severity === "error");
    expect(errors.map(({ path }) => path)).toEqual([
      ["services", "web", "mounts", 0, "mode"],
      ["services", "granted", "configs", 0, "mode"],
    ]);
    await expect(plan()).rejects.toMatchObject({ _tag: "LandofileValidationError" });
  },
);

test("content over 64 KiB is refused where it is written, without repeating it", async () => {
  const content = "é".repeat(32 * 1024 + 1);
  await write(".lando.yml", [
    "name: inline",
    "configs:",
    "  demo:",
    `    content: ${content}`,
    "services:",
    ...service(["mounts:", "  - type: inline", "    target: /etc/a", `    content: ${content}`]),
    ...service(["configs:", "  - demo"], "compose", "granted"),
  ]);
  const { violations } = await lint();
  expect(violations.map(({ path }) => path)).toEqual([
    ["services", "web", "mounts", 0, "content"],
    ["configs", "demo", "content"],
  ]);
  expect(JSON.stringify(violations)).not.toContain("éé");
});

test("content is ordinary Landofile text", async () => {
  const text = 'content: "{{ app.name }}/{{ services.db.creds.user }} $${KEEP} {{{{ $HOME"';
  await write(".lando.yml", [
    "name: inline",
    "configs:",
    "  demo:",
    `    ${text}`,
    "services:",
    "  db:",
    "    type: mariadb",
    ...service(
      ["mounts:", "  - type: inline", "    target: /etc/demo.conf", `    ${text}`],
      "compose",
      "mounted",
    ),
    ...service(["configs:", "  - source: demo", "    target: /etc/demo.conf"], "compose", "granted"),
  ]);
  const [mounted] = await mountsAt("/etc/demo.conf", "mounted");
  expect(mounted?.type === "inline" && mounted.content).toMatch(/^inline\/\S+ \$\{KEEP\} \{\{ \$HOME$/u);
  expect(await mountsAt("/etc/demo.conf", "granted")).toEqual([mounted] as never);
});

test("a Lando mount beats a content grant at one target, and two grants there conflict", async () => {
  const base = ["name: inline", "configs:", "  a:", "    content: a", "  b:", "    content: b", "services:"];
  const grant = (name: string) => [`  - source: ${name}`, "    target: /etc/demo.conf"];
  await write(".lando.yml", [
    ...base,
    ...service([
      "mounts:",
      "  - type: inline",
      "    target: /etc/demo.conf",
      "    content: mine",
      "configs:",
      ...grant("a"),
    ]),
  ]);
  expect(await mountsAt("/etc/demo.conf")).toEqual([authored("mine")] as never);
  await write(".lando.yml", [...base, ...service(["configs:", ...grant("a"), ...grant("b")])]);
  await expect(plan()).rejects.toMatchObject({ _tag: "LandofileValidationError" });
});

test("a derived service keeps its parent's inline files", async () => {
  await write(".lando.yml", [
    "name: inline",
    "configs:",
    "  demo:",
    "    content: granted",
    "services:",
    ...service([
      "mounts:",
      "  - type: inline",
      "    target: /etc/a",
      "    content: mounted",
      "configs:",
      "  - source: demo",
      "    target: /etc/b",
    ]),
    "  worker:",
    "    from: web",
    "    command: sleep 1",
  ]);
  const files = ((await plan()).services[ServiceName.make("worker")]?.mounts ?? []).flatMap((mount) =>
    mount.type === "inline" ? [[mount.target, mount.content]] : [],
  );
  expect(files).toEqual([
    ["/etc/a", "mounted"],
    ["/etc/b", "granted"],
  ] as never);
});

test("the plan holds config text only in the inline mounts that grants create", async () => {
  await write(".lando.yml", [
    "name: inline",
    "configs:",
    "  used:",
    "    content: SENTINEL-USED",
    "  unused:",
    "    content: SENTINEL-UNUSED",
    "services:",
    ...service(["configs:", "  - used"]),
  ]);
  const text = JSON.stringify(await plan());
  expect(text.split("SENTINEL-USED")).toHaveLength(2);
  expect(text).not.toContain("SENTINEL-UNUSED");
});

test("a higher layer replaces a config entry whole", async () => {
  await writeFile(join(root, "local.conf"), "local");
  await write(".lando.yml", [
    "name: inline",
    "configs:",
    "  demo:",
    "    content: shared",
    "  other:",
    "    content: kept",
    "services:",
    ...service(["configs:", "  - source: demo", "    target: /etc/demo.conf", "  - other"]),
  ]);
  await write(".lando.local.yml", ["configs:", "  demo:", "    file: ./local.conf"]);
  expect(await mountsAt("/etc/demo.conf")).toMatchObject([
    { type: "bind", source: join(root, "local.conf") },
  ] as never);
  expect(await mountsAt("/other")).toMatchObject([{ type: "inline", content: "kept" }] as never);
});

test("config definitions Lando cannot supply are refused whether or not a service grants them", async () => {
  await writeFile(join(root, "x"), "x");
  await write(".lando.yml", [
    "name: inline",
    "configs:",
    "  both:",
    "    file: ./x",
    "    content: x",
    "  neither: {}",
    "  outside:",
    "    external: true",
    "  granted: {}",
    "services:",
    ...service(["configs:", "  - granted", "  - missing"]),
  ]);
  const { violations } = await lint();
  expect(violations.map(({ path }) => path.join(".")).sort()).toEqual([
    "configs.both",
    "configs.granted",
    "configs.neither",
    "configs.outside.external",
    "services.web.configs.0",
  ]);
  await expect(plan()).rejects.toMatchObject({ _tag: "LandofileValidationError" });
});

test("Varnish runs the VCL a config grant supplies", async () => {
  await write(".lando.yml", [
    "name: inline",
    "configs:",
    "  vcl:",
    '    content: "vcl 4.1;"',
    "services:",
    "  web:",
    "    type: php:8.3",
    "  cache:",
    "    type: varnish",
    "    backend: web",
    "    configs:",
    "      - source: vcl",
    "        target: /etc/varnish/default.vcl",
  ]);
  const cache = (await plan()).services[ServiceName.make("cache")];
  expect([cache?.command ?? []].flat().join(" ")).toContain("-f /etc/varnish/default.vcl");
});

describe("text built from a secret-backed password", () => {
  const text = 'content: "password={{ services.db.creds.password }}"';
  const database = ["  db:", "    type: postgres:17", "    creds:", "      password: ${secret:DB_PASSWORD}"];

  test.each([
    {
      field: "services.web.mounts[0].content",
      lines: [
        "services:",
        ...database,
        ...service(["mounts:", "  - type: inline", "    target: /etc/demo.conf", `    ${text}`]),
      ],
    },
    {
      field: "configs.demo.content",
      lines: [
        "configs:",
        "  demo:",
        `    ${text}`,
        "services:",
        ...database,
        ...service(["configs:", "  - source: demo", "    target: /etc/demo.conf"]),
      ],
    },
  ])("is refused at $field, which names the secret file to use", async ({ field, lines }) => {
    await write(".lando.yml", ["name: secret-text", ...lines]);
    const message = `This expression reads a secret, and ${field} can't hold one.`;

    const { violations } = await lint();
    expect(
      violations
        .filter(({ severity }) => severity === "error")
        .map((issue) => [formatValidationIssuePath(issue.path), issue.message]),
    ).toEqual([[field, message]]);
    await expect(plan()).rejects.toMatchObject({
      message,
      remediation: expect.stringContaining("Declare this text as secrets.<name>.content"),
    });
  });

  test("is delivered as a secret file that keeps the reference", async () => {
    await write(".lando.yml", [
      "name: secret-text",
      "secrets:",
      "  demo:",
      `    ${text}`,
      "services:",
      ...database,
      ...service(["secrets:", "  - source: demo", "    target: /etc/demo.conf"]),
    ]);

    expect((await lint()).violations).toEqual([]);
    expect((await plan()).services[ServiceName.make("web")]?.secretFiles).toMatchObject([
      {
        target: "/etc/demo.conf",
        source: {
          kind: "value",
          value: { _tag: "BoundText", parts: ["password=", { reference: "DB_PASSWORD", encoding: "raw" }] },
        },
      },
    ]);
  });
});
