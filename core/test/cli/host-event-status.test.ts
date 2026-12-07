import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as ConfigLayer from "@lando/engine/services/config";
import { makeLandoPaths } from "@lando/paths";
import { ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { hostEventStatusesForPlan as statusesEffect } from "../../src/cli/commands/host-event-status.ts";

const hostEventStatusesForPlan = (plan: Parameters<typeof statusesEffect>[0]) =>
  Effect.runSync(statusesEffect(plan).pipe(Effect.provide(ConfigLayer.layer)));

const previous = new Map<string, string>();

beforeEach(() => {
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("LANDO_") && value !== undefined) {
      previous.set(key, value);
      delete process.env[key];
    }
  }
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("LANDO_")) delete process.env[key];
  for (const [key, value] of previous) process.env[key] = value;
  previous.clear();
});

const withConfRoot = async (write: (dir: string) => Promise<void>, run: () => void | Promise<void>) => {
  const dir = await mkdtemp(join(tmpdir(), "lando-host-event-status-"));
  process.env.LANDO_USER_CONF_ROOT = dir;
  process.env.LANDO_USER_DATA_ROOT = join(dir, "data");
  process.env.LANDO_USER_CACHE_ROOT = join(dir, "cache");
  try {
    await write(dir);
    await run();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("hostEventStatusesForPlan", () => {
  test.each([
    { web: {}, db: {} },
    { db: {}, web: {} },
  ])("dedupes against the explicit primary regardless of service order", async (services) => {
    await withConfRoot(
      (dir) =>
        writeFile(
          join(dir, "config.yml"),
          "hostEvents:\n  post-start:\n    - echo db\n    - cmd: echo web\n      service: web\n",
        ),
      () => {
        const statuses = hostEventStatusesForPlan({
          name: "site",
          root: "/apps/site",
          services,
          primary: ServiceName.make("db"),
          events: { "post-start": [{ cmd: "echo db", service: "db" }] },
        });
        expect(statuses.map((entry) => [entry.step, entry.status])).toEqual([
          ["echo db", "deduped"],
          [{ cmd: "echo web", service: "web" }, "active"],
        ]);
      },
    );
  });

  test.each([
    { primary: ServiceName.make("typo") },
    { uncertainPaths: [["primary"]] },
    { uncertainPaths: [["services", "other"]] },
  ] as const)("omits invalid or uncertain defaults while retaining independent statuses", async (claims) => {
    await withConfRoot(
      (dir) =>
        writeFile(
          join(dir, "config.yml"),
          [
            "hostEvents:",
            "  post-start:",
            "    - echo default",
            "    - cmd: echo possible duplicate",
            "      service: db",
            "    - cmd: echo explicit",
            "      service: db",
            "    - cmd: echo host",
            '      service: ":host"',
          ].join("\n"),
        ),
      () => {
        const statuses = hostEventStatusesForPlan({
          name: "site",
          root: "/apps/site",
          services: { web: {}, db: {} },
          ...claims,
          events: { "post-start": ["echo possible duplicate"] },
        });
        expect(statuses.map(({ index, status }) => [index, status])).toEqual([
          [2, "active"],
          [3, "active"],
        ]);
      },
    );
  });

  test("honors the global and scratch exclusion", async () => {
    await withConfRoot(
      (dir) =>
        writeFile(
          join(dir, "config.yml"),
          'hostEvents:\n  pre-start:\n    - cmd: echo host\n      service: ":host"\n',
        ),
      () => {
        const paths = makeLandoPaths();
        expect(
          hostEventStatusesForPlan({
            name: "global",
            root: "/apps/site",
            services: { web: {} },
          }),
        ).toEqual([]);
        expect(
          hostEventStatusesForPlan({
            name: "site",
            root: paths.globalAppRoot,
            services: { web: {} },
          }),
        ).toEqual([]);
        expect(
          hostEventStatusesForPlan({
            name: "scratch",
            root: join(paths.scratchDir, "work"),
            services: { web: {} },
          }),
        ).toEqual([]);
      },
    );
  });

  test("treats an implicit web service as the planner primary", async () => {
    await withConfRoot(
      (dir) => writeFile(join(dir, "config.yml"), "hostEvents:\n  post-start:\n    - echo web\n"),
      () => {
        const statuses = hostEventStatusesForPlan({
          name: "site",
          root: "/apps/site",
          services: { web: {}, worker: {} },
        });
        expect(statuses.map((entry) => [entry.step, entry.status])).toEqual([["echo web", "active"]]);
      },
    );
  });

  test("skips an implicit host step when there is no default service", async () => {
    await withConfRoot(
      (dir) => writeFile(join(dir, "config.yml"), "hostEvents:\n  post-start:\n    - echo web\n"),
      () => {
        const statuses = hostEventStatusesForPlan({
          name: "site",
          root: "/apps/site",
          services: { app: {}, worker: {} },
        });
        expect(statuses.map(({ index, status }) => [index, status])).toEqual([[0, "skipped"]]);
      },
    );
  });

  test("surfaces a config.yml hostEvents load error", async () => {
    await withConfRoot(
      (dir) => writeFile(join(dir, "config.yml"), "hostEvents:\n  pre-start:\n    - echo container\n"),
      () => {
        const error = Effect.runSync(
          statusesEffect({
            name: "site",
            root: "/apps/site",
            services: { web: {} },
          }).pipe(Effect.provide(ConfigLayer.layer), Effect.flip),
        );
        expect(error).toMatchObject({
          _tag: "ConfigError",
          issues: [{ path: ["hostEvents", "pre-start", 0] }],
        });
      },
    );
  });
});
