import { afterEach, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openLandoRuntime } from "@lando/core";
import { AbsolutePath } from "@lando/core/schema";
import { Effect } from "effect";
import { openStdioSession } from "../mcp/stdio-session.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A project whose service reads a secret file from outside the project, which needs approval. */
const makeProject = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-preview-approval-")));
  roots.push(root);
  const at = (...path: readonly string[]) => AbsolutePath.make(join(root, ...path));
  await Bun.write(at("token"), "hunter2");
  await Bun.write(
    at("app", ".lando.yml"),
    `name: preview-approval
router:
  enabled: false
secrets:
  token:
    file: ${at("token")}
services:
  web:
    type: node:22
    command: node server.js
    secrets:
      - token
`,
  );
  return { at, approvals: () => Bun.file(at("conf", "host-approvals.json")).exists() };
};

test("a library preview never asks the host to approve the project", async () => {
  const { at, approvals } = await makeProject();
  let asked = 0;
  const outcome = await Effect.runPromise(
    Effect.scoped(
      openLandoRuntime({
        cwd: at("app"),
        config: {
          userDataRoot: at("data"),
          userConfRoot: at("conf"),
          userCacheRoot: at("cache"),
          systemPluginRoot: at("plugins"),
        },
        plugins: { policy: "bundled-only" },
        projectHostApproval: () => {
          asked++;
          return true;
        },
      }).pipe(
        Effect.flatMap((runtime) => runtime.app()),
        Effect.flatMap((app) => Effect.flip(app.previewChanges({ operation: "start" }))),
      ),
    ),
  );
  expect(outcome).toMatchObject({ _tag: "HostApprovalRequiredError" });
  expect(asked).toBe(0);
  expect(await approvals()).toBe(false);
}, 60_000);

test("an inline Landofile asks for a host variable as a project file does", async () => {
  const { at } = await makeProject();
  const landofile = {
    name: "inline-approval",
    router: { enabled: false },
    services: {
      web: { type: "node:22", command: "node server.js", environment: { REGION: "{{ env.INLINE_REGION }}" } },
    },
  };
  process.env.INLINE_REGION = "north";
  try {
    const refused = await Effect.runPromise(
      Effect.scoped(
        openLandoRuntime({
          cwd: at("app"),
          config: {
            userDataRoot: at("data"),
            userConfRoot: at("conf"),
            userCacheRoot: at("cache"),
            systemPluginRoot: at("plugins"),
          },
          plugins: { policy: "bundled-only" },
        }).pipe(
          Effect.flatMap((runtime) => runtime.app({ landofile: landofile as never, root: at("app") })),
          Effect.flatMap((app) => Effect.flip(app.previewChanges({ operation: "start" }))),
        ),
      ),
    );
    expect(refused).toMatchObject({
      _tag: "HostApprovalRequiredError",
      items: [{ kind: "environment", detail: ["Read INLINE_REGION from your environment"] }],
    });
  } finally {
    delete process.env.INLINE_REGION;
  }
}, 60_000);

test("a dry run in an MCP session started with --trust-project saves no approval", async () => {
  const { at, approvals } = await makeProject();
  const session = openStdioSession({
    command: [process.execPath, resolve(import.meta.dirname, "../../bin/lando.ts"), "--trust-project", "mcp"],
    cwd: at("app"),
    env: {
      ...process.env,
      LANDO_USER_DATA_ROOT: at("data"),
      LANDO_USER_CACHE_ROOT: at("cache"),
      LANDO_USER_CONF_ROOT: at("conf"),
      LANDO_SYSTEM_PLUGIN_ROOT: at("plugins"),
      LANDO_PROVIDER: "podman",
      LANDO_TEST_PODMAN_SOCKET: at("no-engine.sock"),
    },
  });
  try {
    await session.initialize();
    const called = await session.request("tools/call", {
      name: "app:start",
      arguments: { flags: { "dry-run": true } },
    });
    expect(JSON.stringify(called)).toContain("HostApprovalRequiredError");
    expect(await approvals()).toBe(false);
  } finally {
    session.child.kill();
    await session.child.exited;
  }
}, 60_000);
