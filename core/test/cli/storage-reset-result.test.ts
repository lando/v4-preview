import { expect, test } from "bun:test";
import { displayWidth, stripAnsi } from "@lando/renderer/console-layout";
import type { StorageResetAppResult } from "@lando/sdk/app";
import { renderStorageResetResult } from "../../src/cli/commands/storage";
import type { RenderContext } from "../../src/cli/renderer-boundary";

const db = {
  store: "db-data",
  scope: "service",
  role: "data",
  databaseFamily: "mysql",
  mounts: [{ service: "db", target: "/var/lib/mysql" }],
} as const;

const result: StorageResetAppResult = {
  app: "shop",
  servicesStarted: [{ name: "db", state: "running", connections: [], routes: [] }],
  storage: {
    reset: [
      { ...db, previous: "removed", fresh: "created" },
      {
        store: "dependencies",
        scope: "service",
        role: "dependency-environment",
        mounts: [{ service: "web", target: "/app/.venv" }],
        previous: "absent",
        fresh: "created",
      },
    ],
    kept: [
      {
        store: "web-home",
        scope: "service",
        role: "home",
        mounts: [{ service: "web", target: "/home/web" }],
        disposition: "protected",
        reason: "home",
      },
      {
        store: "web-data",
        scope: "service",
        role: "data",
        mounts: [{ service: "web", target: "/app/data" }],
        disposition: "not-targeted",
      },
    ],
  },
};

const decorated: RenderContext = {
  mode: "lando",
  format: "text",
  columns: 80,
  isTTY: true,
  colorMode: "auto",
};

test.each([undefined, decorated])("reports mount and outcome for each reset or kept store (%j)", (ctx) => {
  const output = renderStorageResetResult(result, ctx);
  const text = stripAnsi(output);
  expect(text).toMatch(/db: \/var\/lib\/mysql\s+(?:— )?replaced/u);
  expect(text).toContain("mysql data, volume db-data");
  expect(text).toMatch(/web: \/app\/\.venv\s+(?:— )?absent before, created/u);
  expect(text).toContain("dependency environment, volume dependencies");
  expect(text).toMatch(/web: \/home\/web\s+(?:— )?kept \(home\)/u);
  expect(text).toContain("home directory, volume web-home");
  expect(text).toMatch(/web: \/app\/data\s+(?:— )?kept \(not targeted\)/u);
  expect(text).toContain("Lando did not snapshot the deleted volumes.");
  if (ctx !== undefined) {
    for (const line of output.split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(80);
  }
});

test.each([
  { previous: "removed", outcome: "deleted, new volume not confirmed", deleted: true },
  { previous: "absent", outcome: "absent before, creation not confirmed", deleted: false },
] as const)(
  "distinguishes unconfirmed creation after $previous storage",
  ({ previous, outcome, deleted }) => {
    const text = renderStorageResetResult({
      ...result,
      storage: { reset: [{ ...db, previous, fresh: "unconfirmed" }], kept: [] },
    });

    expect(text).toContain(`db: /var/lib/mysql — ${outcome}`);
    expect(text.includes("Lando did not snapshot the deleted volumes.")).toBe(deleted);
  },
);

test.each([undefined, decorated])(
  "escapes terminal controls in service, path, and volume names (%j)",
  (ctx) => {
    const output = renderStorageResetResult(
      {
        ...result,
        storage: {
          reset: [
            {
              ...db,
              store: "db\u001b]0;owned\u0007",
              mounts: [{ service: "db\u009b", target: "/var/lib/mysql\nforged" }],
              previous: "removed",
              fresh: "created",
            },
          ],
          kept: [],
        },
      },
      ctx,
    );
    const text = stripAnsi(output);
    expect(text).toContain("db\\u009b: /var/lib/mysql\\u000aforged");
    expect(text).toContain("volume db\\u001b]0;owned\\u0007");
    expect(text).not.toContain("\u0007");
    expect(text).not.toContain("\u009b");
  },
);
