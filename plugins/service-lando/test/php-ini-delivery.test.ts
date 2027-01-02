import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withPathEntries } from "@lando/container-runtime/environment-path-entries";
import { ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { php83ServiceType } from "../src/services/php.ts";
import { buildStepsOf } from "./support/error-pages.ts";
import { planMysqlApp as planApp } from "./support/mysql-planner.ts";
import { refusedIssues } from "./support/refused-plan.ts";

const STOCK = "/usr/local/etc/php/conf.d";
const LANDO = "/usr/local/share/lando/php";

type Input = Readonly<Record<string, unknown>>;

const config = (input: Input) => Schema.decodeUnknownSync(ServiceConfig)(input);
const planServices = async (services: Readonly<Record<string, Input>>) =>
  (
    await planApp(
      Object.fromEntries(
        Object.entries(services).map(([name, input]) => [ServiceName.make(name), config(input)]),
      ),
    )
  ).services;
const service = (services: Awaited<ReturnType<typeof planServices>>, name: string): ServicePlan => {
  const plan = services[ServiceName.make(name)];
  if (plan === undefined) throw new Error(`planned service ${name} missing`);
  return plan;
};
const planWeb = async (input: Input, more: Readonly<Record<string, Input>> = {}) =>
  service(await planServices({ web: { type: "php:8.3", home: false, ...input }, ...more }), "web");

/** Lando's ini files, in the order PHP reads them. */
const iniFiles = (plan: ServicePlan) =>
  plan.mounts
    .map((mount) => String(mount.target))
    .filter((target) => target.endsWith(".ini"))
    .sort();
/** PHP's scan path in the container, given the image's own environment. */
const scanDir = (plan: ServicePlan, imageEnvironment?: ReadonlyArray<string>) =>
  withPathEntries(
    plan,
    Object.fromEntries(
      Object.entries(plan.environment).flatMap(([name, value]) =>
        typeof value === "string" ? [[name, value]] : [],
      ),
    ),
    imageEnvironment,
  ).PHP_INI_SCAN_DIR;

const ini = { memory_limit: "1G" };
const mail = { type: "mailpit" };
const all = { ini, configFiles: { php: "package.json" } };
const filesIn = (directory: string) =>
  ["zz-config-files.ini", "zz-lando-mailpit.ini", "zzz-landofile.ini"].map((file) => `${directory}/${file}`);

const authorOwned = [
  { image: "php:8.3-fpm-alpine" },
  { image: "php:8.2-apache-bookworm" },
  { image: "ghcr.io/acme/php:8.3" },
  { build: { context: "." } },
] as const;

let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-php-ini-"));
  await writeFile(join(root, "custom.env"), "PHP_INI_SCAN_DIR=:/from/file\n");
  await writeFile(join(root, "empty.env"), "PHP_INI_SCAN_DIR=\n");
});
afterAll(() => rm(root, { recursive: true, force: true }));

describe("where PHP ini files go", () => {
  test.each(["apache", "fpm", "cli"])("stock %s reads them from its own directory", async (via) => {
    const plan = await planWeb({ via, ...all }, { mail });
    expect(iniFiles(plan)).toEqual(filesIn(STOCK));
    expect(scanDir(plan, [])).toBeUndefined();
  });

  test.each([
    { name: "environment", input: { environment: { PHP_INI_SCAN_DIR: "/custom" } }, composed: "/custom" },
    { name: "env_file", input: () => ({ env_file: [join(root, "custom.env")] }), composed: ":/from/file" },
  ])("stock reads them last after a scan path that $name sets", async ({ input, composed }) => {
    const authored = typeof input === "function" ? input() : input;
    const plan = await planWeb({ ...all, ...authored }, { mail });
    expect(iniFiles(plan)).toEqual(filesIn(LANDO));
    expect(scanDir(plan)).toBe(`${composed}:${LANDO}`);
  });

  describe.each(authorOwned)("%j", (runtime) => {
    test.each(["apache", "fpm", "cli"])("%s reads them from Lando's directory, last", async (via) => {
      const plan = await planWeb({ ...runtime, via, ...all }, { mail });
      expect(iniFiles(plan)).toEqual(filesIn(LANDO));
      expect(scanDir(plan)).toBe(`:${LANDO}`);
    });

    test("sets nothing when there is nothing to deliver", async () => {
      const plan = await planWeb({ ...runtime, ini: {} }, { mail: { ...mail, mailFrom: false } });
      expect(iniFiles(plan)).toEqual([]);
      expect(scanDir(plan, [])).toBeUndefined();
    });
  });

  test.each([
    { name: "ini", input: { ini }, services: {}, file: "zzz-landofile.ini" },
    {
      name: "configFiles.php",
      input: { configFiles: all.configFiles },
      services: {},
      file: "zz-config-files.ini",
    },
    { name: "mail", input: {}, services: { mail }, file: "zz-lando-mailpit.ini" },
  ])("$name alone adds the scan path", async ({ input, services, file }) => {
    const plan = await planWeb({ image: "ghcr.io/acme/php:8.3", ...input }, services);
    expect(iniFiles(plan)).toEqual([`${LANDO}/${file}`]);
    expect(scanDir(plan)).toBe(`:${LANDO}`);
    expect(scanDir(plan, ["PHP_INI_SCAN_DIR=:/image"])).toBe(`:/image:${LANDO}`);
  });
});

describe("the lando xdebug switch", () => {
  const switchFile = async (input: Input) => {
    const { tooling } = await Effect.runPromise(
      php83ServiceType.resolve({
        appName: "myapp",
        name: "web",
        service: config({ type: "php:8.3", xdebug: true, ...input }),
        appRoot: "/srv/app",
        metadata: { resolvedAt: "2026-10-28T00:00:00Z", source: "php-ini-delivery", runtime: 4 },
      }),
    );
    return String(tooling?.xdebug?.cmd?.[2]).match(/^ini="(.+)"$/mu)?.[1];
  };

  test.each([
    { input: {}, directory: STOCK },
    { input: { environment: { PHP_INI_SCAN_DIR: "/custom" } }, directory: LANDO },
  ])(
    "writes to $directory on a stock image with $input, as the image build does",
    async ({ input, directory }) => {
      const file = `${directory}/zz-lando-xdebug.ini`;
      expect(await switchFile(input)).toBe(file);
      const install = buildStepsOf(await planWeb({ ...input, xdebug: "develop" })).find(
        ({ id }) => id === "service-lando.php:xdebug",
      );
      expect(String(install?.command)).toEndWith(` > ${file}`);
    },
  );

  test.each(authorOwned)("writes to Lando's directory, which %j reads last", async (runtime) => {
    expect(await switchFile(runtime)).toBe(`${LANDO}/zz-lando-xdebug.ini`);
    const plan = await planWeb({ ...runtime, xdebug: true });
    expect(scanDir(plan, ["PHP_INI_SCAN_DIR=:/image"])).toBe(`:/image:${LANDO}`);
  });
});

describe("an authored PHP_INI_SCAN_DIR on the author's own image", () => {
  const authored = [
    { name: "a directory list", value: ":/custom", composed: `:/custom:${LANDO}` },
    { name: "a path without the image's directory", value: "/custom", composed: `/custom:${LANDO}` },
    { name: "an empty value, which scans nothing", value: "", composed: LANDO },
    { name: "Lando's directory", value: `${LANDO}:/after`, composed: `${LANDO}:/after:${LANDO}` },
  ];
  const deliveries = [
    { by: "ini", input: { ini }, services: {} },
    { by: "mail", input: {}, services: { mail } },
    { by: "ini and mail", input: { ini }, services: { mail } },
  ];
  for (const { by, input, services } of deliveries)
    test.each(authored)(`keeps $name, with Lando's directory for ${by}`, async ({ value, composed }) => {
      const plan = await planWeb(
        { image: "ghcr.io/acme/php:8.3", environment: { PHP_INI_SCAN_DIR: value }, ...input },
        services,
      );
      expect(scanDir(plan, ["PHP_INI_SCAN_DIR=:/image"])).toBe(composed);
    });

  test.each([
    { file: "custom.env", composed: `:/from/file:${LANDO}` },
    { file: "empty.env", composed: LANDO },
  ])("counts when $file sets it", async ({ file, composed }) => {
    const env_file = [join(root, file)];
    const image = "ghcr.io/acme/php:8.3";
    expect(scanDir(await planWeb({ image, env_file, ini }))).toBe(composed);
    expect(scanDir(await planWeb({ image, env_file }, { mail }))).toBe(composed);
  });

  test("stays as written when Lando delivers nothing", async () => {
    const plan = await planWeb({
      image: "ghcr.io/acme/php:8.3",
      environment: { PHP_INI_SCAN_DIR: "/custom" },
    });
    expect(scanDir(plan)).toBe("/custom");
  });
});

describe("mounts over Lando's directory on the author's own image", () => {
  const image = "ghcr.io/acme/php:8.3";
  const claims = [
    { mounts: [`./php:${LANDO}`] },
    { volumes: ["php:/usr/local/share/lando"] },
    { storage: [`${LANDO}/`] },
    { tmpfs: [`${LANDO}:size=1m`] },
  ];
  test.each(claims)("refuses %j for every file Lando would mount there", async (claim) => {
    const reasons = async (input: Input, services: Readonly<Record<string, Input>> = {}) =>
      (await refusedIssues(planWeb({ image, ...claim, ...input }, services))).map(({ path, reason }) => ({
        path,
        reason,
      }));
    const reason = "settings.reserved-mount";
    expect(await reasons({ ini })).toEqual([{ path: ["ini"], reason }]);
    expect(await reasons({ configFiles: all.configFiles })).toEqual([
      { path: ["configFiles", "php"], reason },
    ]);
    expect(await reasons({}, { mail })).toEqual([{ path: [], reason }]);
  });

  test("leaves the directory to the author when Lando mounts nothing there", async () => {
    await expect(planWeb({ image, mounts: [`./php:${LANDO}`] })).resolves.toBeDefined();
  });

  test("leaves PHP's stock directory to the author on an author's own image", async () => {
    const plan = await planWeb({ image, ini, mounts: [`./php:${STOCK}`] });
    expect(iniFiles(plan)).toEqual([`${LANDO}/zzz-landofile.ini`]);
  });
});

test.each(authorOwned)("a worker and a schedule keep the settings of %j", async (runtime) => {
  const services = await planServices({
    web: {
      type: "php:8.3",
      home: false,
      ...runtime,
      ...all,
      schedule: [{ name: "tick", every: "@hourly", run: "true" }],
    },
    worker: { from: "web", command: ["php", "worker.php"] },
    mail,
  });
  for (const name of ["web", "worker", "web-schedule"]) {
    const plan = service(services, name);
    expect(iniFiles(plan)).toEqual(filesIn(LANDO));
    expect(scanDir(plan, ["PHP_INI_SCAN_DIR=:/image"])).toBe(`:/image:${LANDO}`);
  }
});

test("a build.prepare step reads the same settings", async () => {
  const services = await planServices({
    web: { type: "php:8.3", home: false, image: "ghcr.io/acme/php:8.3", ini, build: { prepare: ["php -i"] } },
  });
  const job = Object.values(services).find(({ name }) => name !== "web");
  if (job === undefined) throw new Error("planned prepare job missing");
  expect(iniFiles(job)).toEqual([`${LANDO}/zzz-landofile.ini`]);
  expect(scanDir(job, ["PHP_INI_SCAN_DIR=:/image"])).toBe(`:/image:${LANDO}`);
});
