import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConfigFingerprint } from "@lando/container-runtime/create-fingerprint";
import { LandofileValidationError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import * as Registry from "../../src/plugins/registry.ts";
import { buildKeyForService } from "../../src/services/build-key.ts";
import * as FileSystem from "../../src/services/file-system.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";

const web = ServiceName.make("web");
const PHP_INI = "/usr/local/etc/php/conf.d/zz-config-files.ini";
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-config-slots-"));
  await writeFile(join(root, "php.ini"), "memory_limit = 1G\n");
  await writeFile(join(root, "server.conf"), "");
  await mkdir(join(root, "conf"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const plan = (service: Record<string, unknown>) =>
  compileTestLandofile({ name: "slots", services: { web: service } }, root).pipe(
    Effect.flatMap((landofile) =>
      planApp(
        { purpose: "create", landofile, providerCapabilities: TestRuntimeProvider.capabilities },
        Layer.merge(Registry.layer, FileSystem.layer),
      ),
    ),
  );

const planned = async (service: Record<string, unknown>) => {
  const app = await Effect.runPromise(plan(service));
  const planned = app.services[web];
  if (planned === undefined) throw new Error("Missing planned service");
  return {
    phpMounts: planned.mounts.filter(({ target }) => target === PHP_INI),
    targets: planned.mounts.map(({ target }) => String(target)),
    buildKey: await Effect.runPromise(buildKeyForService(TestRuntimeProvider, planned)),
    container: Result.getOrThrow(createConfigFingerprint(app, planned, {})),
  };
};

const refusal = async (service: Record<string, unknown>) => {
  const result = await Effect.runPromise(Effect.result(plan(service)));
  if (Result.isSuccess(result) || !(result.failure instanceof LandofileValidationError))
    throw new Error("Expected planning to refuse the service");
  return result.failure.issues.map(({ path, reason }) => ({ path, reason }));
};

test.each(["apache", "fpm", "cli"])("mounts configFiles.php read-only on stock %s", async (via) => {
  const { phpMounts } = await planned({ type: "php:8.3", via, configFiles: { php: "php.ini" } });
  expect(phpMounts).toEqual([
    expect.objectContaining({ type: "bind", source: join(root, "php.ini"), readOnly: true }),
  ]);
});

test.each([{}, { image: "example/php:custom" }])(
  "an edited php.ini replaces the container and keeps the image %j",
  async (image) => {
    const service = { type: "php:8.3", ...image, configFiles: { php: "php.ini" } };
    const before = await planned(service);
    await writeFile(join(root, "php.ini"), "memory_limit = 2G\n");
    const after = await planned(service);
    expect(after.buildKey).toBe(before.buildKey);
    expect(after.container).not.toBe(before.container);
    expect((await planned({ type: "php:8.3", ...image })).buildKey).toBe(before.buildKey);
  },
);

test.each([{}, { image: "example/nginx:custom" }])(
  "an edited nginx snippet replaces the container and keeps the image %j",
  async (image) => {
    const service = { type: "nginx", ...image, configFiles: { server: "server.conf" } };
    const before = await planned(service);
    await writeFile(join(root, "server.conf"), 'location = /ready { return 200 "ready"; }\n');
    const after = await planned(service);
    expect(after.buildKey).toBe(before.buildKey);
    expect(after.container).not.toBe(before.container);
  },
);

test("loads between the image's ini files and the files Lando and ini: write", async () => {
  const { targets } = await planned({
    type: "php:8.3",
    configFiles: { php: "php.ini" },
    ini: { memory_limit: "3G" },
  });
  const files = targets
    .filter((target) => target.startsWith("/usr/local/etc/php/conf.d/"))
    .map((target) => target.slice("/usr/local/etc/php/conf.d/".length));
  expect(
    [
      ...files,
      "docker-php-ext-zip.ini",
      "10-lando-baseline.ini",
      "zz-lando-xdebug.ini",
      "zz-lando-mailpit.ini",
    ].sort(),
  ).toEqual([
    "10-lando-baseline.ini",
    "docker-php-ext-zip.ini",
    "zz-config-files.ini",
    "zz-lando-mailpit.ini",
    "zz-lando-xdebug.ini",
    "zzz-landofile.ini",
  ]);
});

test.each([
  {
    image: "example/php:custom",
    mounts: ["./conf:/usr/local/share/lando/php"],
    configFiles: { php: "php.ini" },
    reason: "settings.reserved-mount",
  },
  {
    mounts: ["./conf:/usr/local/etc/php/conf.d"],
    configFiles: { php: "php.ini" },
    reason: "settings.reserved-mount",
  },
])("refuses configFiles.php it can't deliver: $reason", async ({ reason, ...service }) => {
  expect(await refusal({ type: "php:8.3", ...service })).toEqual([
    { path: ["services", "web", "configFiles", "php"], reason },
  ]);
});

test.each([
  { type: "nginx", slot: "php", source: "php.ini" },
  { type: "postgres", slot: "php", source: "php.ini" },
  { type: "lando", image: "alpine", slot: "php", source: "php.ini" },
  { type: "compose", image: "alpine", slot: "server", source: "server.conf" },
  { type: "php:8.3", slot: "server", source: "server.conf" },
  { type: "redis", slot: "server", source: "server.conf" },
  { type: "mysql", slot: "dir", source: "conf" },
])("refuses configFiles.$slot on $type, which does not read it", async ({ slot, source, ...service }) => {
  expect(await refusal({ ...service, configFiles: { [slot]: source } })).toEqual([
    { path: ["services", "web", "configFiles", slot], reason: undefined },
  ]);
});
