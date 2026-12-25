import { describe, expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";
import { ServiceFeatureError } from "@lando/sdk/errors";
import type { AppFeatureContext, ClonedServiceRequest } from "@lando/sdk/services";
import { Effect } from "effect";

import { scheduleCompileFeature } from "../src/app-feature.ts";
import { parseScheduleServeArgv } from "../src/scheduler-argv.ts";

type ServiceView = AppFeatureContext["selected"][number];

const APP_ROOT = "/srv/schedule-compile";

const view = (name: string, config: ServiceView["normalizedConfig"]): ServiceView => ({
  serviceName: name,
  serviceType: "compose",
  base: "l337" as const,
  primary: name === "web",
  featureIds: [],
  normalizedConfig: config,
});

const context = (services: ReadonlyArray<ServiceView>, clones: ClonedServiceRequest[], appRoot = APP_ROOT) =>
  ({
    featureId: scheduleCompileFeature.id,
    appName: "schedule-compile",
    appRoot,
    config: {},
    selected: services,
    forEachMutable: () => undefined,
    select: () => undefined,
    addClonedService: (request) => {
      clones.push(request);
    },
  }) satisfies AppFeatureContext;

const apply = async (services: ReadonlyArray<ServiceView>, appRoot = APP_ROOT) => {
  const clones: ClonedServiceRequest[] = [];
  await Effect.runPromise(scheduleCompileFeature.apply(context(services, clones, appRoot)));
  return clones;
};

const applyFailure = (services: ReadonlyArray<ServiceView>) =>
  Effect.runPromise(Effect.flip(scheduleCompileFeature.apply(context(services, []))));

const job = (name: string, every: string, run: string | ReadonlyArray<string>, user?: string) => ({
  name,
  every,
  run: typeof run === "string" ? run : ([...run] as [string, ...string[]]),
  ...(user === undefined ? {} : { user }),
});

const table = (clone: ClonedServiceRequest | undefined) => parseScheduleServeArgv(clone?.command);

const zoneOf = async (environment: ServiceView["normalizedConfig"]["environment"]) => {
  const [clone] = await apply([
    view("web", {
      image: "alpine:3.22",
      ...(environment === undefined ? {} : { environment }),
      schedule: [job("tick", "@hourly", "true")],
    }),
  ]);
  return table(clone)?.zone;
};

describe("schedule compile feature", () => {
  test("gives each user group one sidecar whose process is the scheduler, with no build steps", async () => {
    // Given
    const services = [
      view("web", {
        image: "php:8.3",
        user: "1001",
        environment: { TZ: "UTC", DB_HOST: "db" },
        schedule: [
          job("tick", "@every 1s", "true"),
          job("other", "@every 5m", ["touch", "/app/other"], "1002"),
          job("named", "@hourly", "echo named", "nobody"),
        ],
      }),
      view("db", { image: "mariadb:11", appMount: false }),
    ];

    // When
    const clones = await apply(services);

    // Then
    expect(clones.map((clone) => [clone.name, clone.user])).toEqual([
      ["web-schedule", undefined],
      ["web-schedule-1002", "1002"],
      ["web-schedule-nobody", "nobody"],
    ]);
    expect(clones.every((clone) => clone.from === "web" && clone.extraBuildSteps === undefined)).toBe(true);
    expect(clones.map((clone) => clone.omitConfigKeys)).toEqual([["schedule"], ["schedule"], ["schedule"]]);
    const [inherit] = clones;
    expect(inherit?.command.slice(0, 2)).toEqual([
      "/run/lando/helper/engines/lando-scheduler",
      "schedule-serve",
    ]);
    expect(table(inherit)).toEqual({
      state: expect.stringMatching(/^\/tmp\/lando-schedule-[0-9a-f]{16}$/u),
      zone: "UTC",
      jobs: [{ name: "tick", schedule: "* * * * * *", run: "true", overlap: "skip" }],
    });
    expect(table(clones[1])?.jobs).toEqual([
      { name: "other", schedule: "0 */5 * * * *", run: ["touch", "/app/other"], overlap: "skip" },
    ]);
  });

  test("passes one --job argument per job, each a strict JSON object", async () => {
    const [clone] = await apply([
      view("web", {
        image: "alpine:3.22",
        schedule: [
          { ...job("sync", " */5  *   * * * ", "true"), overlap: "allow" as const },
          job("tick", "@hourly", ["php", "cron.php"]),
        ],
      }),
    ]);
    const argv: ReadonlyArray<string> = Array.isArray(clone?.command) ? clone.command : [];
    const jobs = argv.flatMap((arg, index) => (argv[index - 1] === "--job" ? [arg] : []));
    expect(jobs).toEqual([
      '{"name":"sync","schedule":"0 */5 * * * *","run":"true","overlap":"allow"}',
      '{"name":"tick","schedule":"0 0 * * * *","run":["php","cron.php"],"overlap":"skip"}',
    ]);
  });

  test("asks for a shell only for a sidecar that runs a string run", async () => {
    const clones = await apply([
      view("web", {
        image: "alpine:3.22",
        schedule: [job("shell", "@hourly", "echo hi"), job("argv", "@hourly", ["true"], "1002")],
      }),
    ]);
    expect(clones.map((clone) => [clone.name, clone.requiresShell])).toEqual([
      ["web-schedule", true],
      ["web-schedule-1002", undefined],
    ]);
    expect("requiresShell" in (clones[1] ?? {})).toBe(false);
  });

  test("keeps each sidecar's state directory apart across sidecars and apps", async () => {
    const services = [
      view("web", {
        image: "alpine:3.22",
        schedule: [job("a", "@hourly", "true"), job("b", "@hourly", "true", "1002")],
      }),
    ];
    const here = (await apply(services)).map((clone) => table(clone)?.state);
    const elsewhere = (await apply(services, "/srv/other-app")).map((clone) => table(clone)?.state);
    expect(new Set([...here, ...elsewhere]).size).toBe(4);
    expect(await apply(services).then((clones) => clones.map((clone) => table(clone)?.state))).toEqual(here);
  });

  test("an inherit group keeps the plain sidecar name when an explicit user group comes first", async () => {
    const clones = await apply([
      view("web", {
        image: "alpine:3.22",
        schedule: [job("first", "@hourly", "true", "www-data"), job("inherit", "@daily", "true")],
      }),
    ]);
    expect(clones.map((clone) => clone.name)).toEqual(["web-schedule-www-data", "web-schedule"]);
    expect(clones[0]?.user).toBe("www-data");
    expect("user" in (clones[1] ?? {})).toBe(false);
  });

  test("no schedule means no clone", async () => {
    expect(await apply([view("web", { image: "alpine:3.22" })])).toEqual([]);
  });

  test.each([
    ["an unset TZ", undefined, "UTC"],
    ["TZ UTC", { TZ: "UTC" }, "UTC"],
    ["TZ America/Chicago", { TZ: "America/Chicago" }, "America/Chicago"],
    ["TZ with the POSIX load prefix", { TZ: ":America/Chicago" }, "America/Chicago"],
    ["a TZ alias the zone database keeps", { TZ: "US/Eastern" }, "US/Eastern"],
    ["a non-string TZ descriptor", { TZ: { _tag: "SecretRef", reference: "TZ" } }, "UTC"],
  ] as const)("%s gives the scheduler zone %s", async (_label, environment, zone) => {
    expect(await zoneOf(environment)).toBe(zone);
  });

  test.each([
    "EST5EDT,M3.2.0,M11.1.0",
    "<+03>-3",
    "america/chicago",
    "Mars/Olympus_Mons",
    "Europe/Berlin; touch /tmp/pwned",
  ])("refuses TZ %s at planning, at the service's TZ", async (tz) => {
    // Given / When
    const error = await applyFailure([
      view("web", {
        image: "alpine:3.22",
        environment: { TZ: tz },
        schedule: [job("tick", "@hourly", "true")],
      }),
    ]);

    // Then
    expect(error).toBeInstanceOf(ServiceFeatureError);
    expect(error).toMatchObject({
      feature: "schedule.compile",
      service: "web",
      message: expect.stringContaining(`TZ=${tz}`),
      issues: [{ path: ["environment", "TZ"] }],
      remediation: expect.stringContaining("America/Chicago"),
    });
  });

  test("refuses a job too large for one scheduler argument, at its run", async () => {
    const error = await applyFailure([
      view("web", {
        image: "alpine:3.22",
        schedule: [job("small", "@hourly", "true"), job("huge", "@hourly", `echo ${"x".repeat(100_000)}`)],
      }),
    ]);
    expect(error).toBeInstanceOf(ServiceFeatureError);
    expect(error).toMatchObject({ service: "web", issues: [{ path: ["schedule", 1, "run"] }] });
  });

  test("refuses a job table too large for the sidecar's process arguments", async () => {
    const schedule = Array.from({ length: 11 }, (_, index) =>
      job(`job${index}`, "@hourly", `echo ${"x".repeat(95_000)}`),
    );
    const error = await applyFailure([view("web", { image: "alpine:3.22", schedule })]);
    expect(error).toBeInstanceOf(ServiceFeatureError);
    expect(error).toMatchObject({ service: "web", issues: [{ path: ["schedule"] }] });
  });
});

test("scheduler plans select owner-specific state directories instead of the pre-upgrade path", async () => {
  const stateFor = async (user?: string, jobUser?: string) => {
    const [clone] = await apply([
      view("web", {
        image: "php:8.3",
        ...(user === undefined ? {} : { user }),
        schedule: [job("tick", "@hourly", "true", jobUser)],
      }),
    ]);
    return table(clone)?.state;
  };
  const inherited = await stateFor();
  const root = await stateFor("root");
  const numeric = await stateFor("1001");
  const jobOwner = await stateFor("www-data", "root");
  const expectedPath = (sidecar: string, owner: string) =>
    `/tmp/lando-schedule-${sha256Hex(`${APP_ROOT}\0${sidecar}\0${owner}`).slice(0, 16)}`;
  const preUpgrade = `/tmp/lando-schedule-${sha256Hex(`${APP_ROOT}\0web-schedule`).slice(0, 16)}`;
  expect([inherited, root, numeric, jobOwner]).toEqual([
    expectedPath("web-schedule", "project-user"),
    expectedPath("web-schedule", "root"),
    expectedPath("web-schedule", "1001"),
    expectedPath("web-schedule-root", "root"),
  ]);
  expect(inherited).not.toBe(preUpgrade);
  expect(inherited).not.toBe(expectedPath("web-schedule", "default"));
});
