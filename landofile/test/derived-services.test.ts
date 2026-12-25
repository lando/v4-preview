import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { lintLandofile } from "../src/lint.ts";
import { loadAuthoredDocuments } from "../src/root-compile.ts";

const file = "/app/.lando.yml";
const local = "/app/.lando.local.yml";
const load = (services: Record<string, unknown>, overlay?: Record<string, unknown>) =>
  loadAuthoredDocuments(
    [
      { file, value: { name: "demo", services } },
      ...(overlay === undefined ? [] : [{ file: local, value: { services: overlay } }]),
    ],
    { appRoot: "/app", file },
  );

test("composes a worker across layers without copying the parent or consuming its command sites", async () => {
  const result = await Effect.runPromise(
    load(
      { worker: { from: "web", api: 4, "x-notes": { owner: "jobs" } } },
      {
        web: { image: "ruby:3.3", environment: { TOKEN: "${secret:WORKER_TOKEN}" } },
        worker: {
          command: ["bin/jobs", "{{ service.port }}", ""],
          restart: "on-failure",
          stop_signal: "SIGINT",
          stop_grace_period: "30s",
        },
      },
    ),
  );
  expect(result.document.services).toHaveProperty("worker", {
    api: 4,
    from: "web",
    command: ["bin/jobs", "{{ service.port }}", ""],
    restart: "on-failure",
    stop_signal: "SIGINT",
    stop_grace_period: 30,
    "x-notes": { owner: "jobs" },
  });
  expect(result.pendingSites.map(({ path }) => path)).toContainEqual(["services", "worker", "command", 1]);
});

test.each([
  [{ from: "web" }, "command", "derived-service.missing-command", []],
  [{ from: "web", command: " \t" }, "command", "derived-service.blank-command", []],
  [{ from: "web", command: [] }, "command", "derived-service.blank-command", []],
  [{ from: "web", command: [" ", "jobs"] }, "command", "derived-service.blank-command", [0]],
  [{ from: "absent", command: "bin/jobs" }, "from", "derived-service.missing-parent", []],
  [{ from: "worker", command: "bin/jobs" }, "from", "derived-service.self-parent", []],
] as const)(
  "refuses an invalid derived service %# at its effective path",
  async (worker, field, reason, tail) => {
    const result = await Effect.runPromise(Effect.flip(load({ web: { image: "ruby:3.3" }, worker })));
    expect(result).toMatchObject({
      _tag: "LandofileValidationError",
      issues: [
        {
          path: ["services", "worker", field, ...tail],
          reason,
          suggestion: expect.any(String),
          source: { file, layer: "canonical" },
        },
      ],
    });
  },
);

test("rejects every edge in a cycle because derived services cannot be parents", async () => {
  const result = await Effect.runPromise(
    Effect.flip(load({ web: { from: "worker", command: "web" }, worker: { from: "web", command: "jobs" } })),
  );
  expect(result).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [
      { path: ["services", "web", "from"], reason: "derived-service.derived-parent" },
      { path: ["services", "worker", "from"], reason: "derived-service.derived-parent" },
    ],
  });
});

test("continues to reject secret references inside a derived command", async () => {
  const result = await Effect.runPromise(
    Effect.flip(
      load({
        web: { image: "ruby:3.3" },
        worker: { from: "web", command: "bin/jobs ${secret:ACCESS_TOKEN}" },
      }),
    ),
  );
  expect(result).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [
      {
        path: ["services", "worker", "command"],
        rule: "unsupported-secret-reference",
        suggestion: expect.stringContaining("environment.ACCESS_TOKEN"),
      },
    ],
  });
});

test("lint locates an otherwise valid service override at the layer that introduced it", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-derived-service-lint-"));
  const override = join(cwd, ".lando.local.yml");
  try {
    await writeFile(
      join(cwd, ".lando.yml"),
      "name: demo\nservices:\n  web:\n    image: ruby:3.3\n  worker:\n    from: web\n    command: bin/jobs\n",
    );
    await writeFile(override, "services:\n  worker:\n    environment:\n      MODE: jobs\n");

    const result = await Effect.runPromise(lintLandofile({ cwd }));

    expect(result).toMatchObject({
      valid: false,
      violations: [
        {
          rule: "landofile.validation",
          reason: "derived-service.override",
          path: ["services", "worker", "environment"],
          source: { file: override, layer: "local", path: ["services", "worker", "environment"] },
          line: 3,
          column: 5,
          scopes: ["effective"],
        },
      ],
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
