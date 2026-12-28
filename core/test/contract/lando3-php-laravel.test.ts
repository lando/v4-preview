import { expect, test } from "bun:test";
import { isPlainRecord } from "@lando/sdk/landofile";
import { convert } from "./lando3-php-extension-fixture.ts";

const convertedWorker = (fragment: unknown) => {
  if (!isPlainRecord(fragment) || !isPlainRecord(fragment.services))
    throw new Error("Expected a converted Laravel services map.");
  const worker = fragment.services.worker;
  if (!isPlainRecord(worker)) throw new Error("Expected a converted Laravel worker.");
  return worker;
};

test("reports each fresh Laravel PHP build owner without suggesting its configured Redis extension", async () => {
  const { extensionNotes, outputs } = await convert(
    "recipe: laravel\nconfig: {php: '8.4', cache: redis, worker: true}\n",
    "config: {php: '8.3'}\n",
  );
  const fragment = outputs[0]?.fragment;
  const worker = convertedWorker(fragment);
  expect(fragment).toHaveProperty("services.appserver.extensions", ["redis"]);
  if (worker.from === undefined) {
    expect(worker).toMatchObject({ type: "php:{{ recipe.php }}", extensions: ["redis"] });
  } else {
    expect(worker.from).toBe("appserver");
  }
  const owners = worker.from === undefined ? ["appserver", "worker"] : ["appserver"];
  expect(extensionNotes).toEqual(
    owners.map((service) =>
      expect.objectContaining({
        sourceId: "app:.lando.local.yml",
        keyPath: ["config", "php"],
        span: expect.objectContaining({ start: expect.objectContaining({ line: 1 }) }),
        compatibility: expect.objectContaining({
          service,
          phpVersion: "8.3",
          configured: ["redis"],
          missing: expect.arrayContaining(["imap", "soap"]),
        }),
      }),
    ),
  );
  for (const { compatibility } of extensionNotes) {
    expect(compatibility.missing).not.toContain("redis");
    expect(compatibility.appendSelector).toBeUndefined();
  }
});

const phpType = "php:{{ recipe.php }}";
const independent = { type: phpType, via: "cli", extensions: ["redis"] } as const;
const worker = { name: "worker", runtime: independent };
const derived = { name: "worker", runtime: { from: "appserver" } };
const renamed = { name: "queue", runtime: independent };
const runtimeOnly = { name: "queue", runtime: independent, when: '{{ eq(env.QUEUE, "on") }}' };

test.each([
  ["updates independent services", worker, true, "php", '"8.6"', "8.6", ["appserver", "worker"]],
  ["skips a derived worker", derived, true, "php", '"8.6"', "8.6", ["appserver"]],
  ["updates an older retained controller", renamed, true, "php", '"8.6"', "8.6", ["appserver", "queue"]],
  [
    "skips a controller gated by the runtime environment",
    runtimeOnly,
    true,
    "php",
    '"8.6"',
    "8.6",
    ["appserver"],
  ],
  ["leaves inactive workers alone", worker, false, "php", '"8.6"', "8.6", ["appserver"]],
  ["enables an independent worker", worker, false, "worker", "true", "8.3", ["worker"]],
  ["ignores unrelated options", worker, true, "webroot", "html", "8.3", []],
] as const)(
  "a legacy overlay on an established Laravel layout %s",
  async (_, controller, enabled, option, value, php, owners) => {
    const { name, runtime } = controller;
    const { outputs } = await convert(
      `recipe: laravel\nconfig: {php: '8.3', cache: redis, database: sqlite, worker: ${enabled}}\n`,
    );
    const converted = outputs[0]?.fragment;
    if (!isPlainRecord(converted)) throw new Error("Expected a converted Laravel fragment.");
    const variants = [
      {
        when: "when" in controller ? controller.when : "{{ recipe.worker }}",
        config: { services: { [name]: { command: "php artisan queue:work", ...runtime } } },
      },
    ];
    const { extensionNotes, outputs: local } = await convert("", `config: {${option}: ${value}}\n`, [
      {
        layerId: "canonical",
        fragment: {
          recipe: converted.recipe,
          services: { appserver: { type: phpType, webroot: "{{ recipe.webroot }}", extensions: ["redis"] } },
          variants:
            "from" in runtime || "when" in controller
              ? variants
              : [
                  ...variants,
                  {
                    when: "{{ and(recipe.worker, recipe.redis) }}",
                    config: {
                      services: {
                        [name]: {
                          extensions: ["redis"],
                          depends_on: ["cache"],
                          dotenv: { values: { REDIS_HOST: "cache" } },
                        },
                      },
                    },
                  },
                ],
        },
      },
    ]);
    expect(local[0]?.fragment).not.toHaveProperty(`services.${name}`);
    expect(local[0]?.fragment).not.toHaveProperty("variants");
    expect(extensionNotes).toEqual(
      owners.map((service) =>
        expect.objectContaining({
          sourceId: "app:.lando.local.yml",
          keyPath: ["config", option],
          span: expect.objectContaining({ start: expect.objectContaining({ line: 1, column: 10 }) }),
          compatibility: expect.objectContaining({
            service,
            phpVersion: php,
            configured: ["redis"],
            missing: expect.arrayContaining(["soap"]),
          }),
        }),
      ),
    );
    for (const { compatibility } of extensionNotes) {
      expect(compatibility.missing).not.toContain("redis");
      expect(compatibility.appendSelector).toBeUndefined();
    }
  },
);

test("reviews a newly materialized Laravel worker only if it owns its build", async () => {
  const { outputs } = await convert("recipe: laravel\nconfig: {php: '8.4', worker: false}\n");
  const { extensionNotes, outputs: local } = await convert("", "config: {cache: redis, worker: true}\n", [
    { layerId: "canonical", fragment: outputs[0]?.fragment },
  ]);
  const fragment = local[0]?.fragment;
  const worker = convertedWorker(fragment);
  if (worker.from !== undefined) {
    expect(worker.from).toBe("appserver");
    expect(extensionNotes).toEqual([]);
    return;
  }
  expect(fragment).toHaveProperty("services.worker.extensions", ["redis"]);
  expect(extensionNotes).toEqual([
    expect.objectContaining({
      sourceId: "app:.lando.local.yml",
      keyPath: ["config", "worker"],
      span: expect.objectContaining({ start: expect.objectContaining({ line: 1, column: 24 }) }),
      compatibility: expect.objectContaining({
        service: "worker",
        phpVersion: "8.4",
        configured: ["redis"],
        missing: expect.arrayContaining(["soap"]),
      }),
    }),
  ]);
  expect(extensionNotes[0]?.compatibility.missing).not.toContain("redis");
  expect(extensionNotes[0]?.compatibility.appendSelector).toBeUndefined();
});
