import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { AbsolutePath, LoadScopedLandofile, ServiceName } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape, UserAppResolver } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { listProfiles, showProfile } from "../src/profile/profiler.ts";
import type { ProfileView } from "../src/profile/reader.ts";
import { type ProfiledApp, startProfiledApp } from "./support/php-xhprof-live.ts";

const socket = resolveLiveProviderSocket();
const START_TIMEOUT = 1_200_000;

const services = {
  app: { type: "php:8.3", xhprof: true, composer: false },
  profiles: { type: "xhgui" },
};
const files = {
  // The slow function loops by itself: a call in the loop would be a function of its own in the profile.
  "slow.php": `<?php
function find_recommendations() { for ($i = $hash = 0; $i < 20_000_000; $i++) $hash ^= $i; return $hash; }
function quick_lookup($id) { return md5($id); }
function render_page() { quick_lookup('a'); find_recommendations(); quick_lookup('b'); }
render_page();
echo 'slow';`,
  // Deeper than 255 levels, where a small counter in the profiler would start again at zero.
  "nested.php": `<?php
function wait_for_api() { usleep(100000); }
function pause_once() { usleep(1000); }
function descend($n) { return $n === 0 ? wait_for_api() : descend($n - 1); }
$job = new class { function run($n) { return $n === 0 ? pause_once() : $this->run($n - 1); } };
descend(1500);
$job->run(3);
echo 'nested';`,
  "large.php": `<?php
for ($c = 0; $c < 60000; $c += 2000) {
    $source = '';
    for ($i = $c; $i < $c + 2000; $i++) $source .= "function large_function_number_$i() {}";
    eval($source);
    for ($i = $c; $i < $c + 2000; $i++) ("large_function_number_$i")();
}
echo 'large';`,
};

describe.skipIf(socket === undefined)("profile commands — live provider", () => {
  let app: ProfiledApp;
  let answerBytes = 0;

  /** The commands against the running app, with XHGui's storage settings optionally replaced. */
  const profiles = (env: Readonly<Record<string, string>> = {}) => {
    const { plan } = app;
    const provider: RuntimeProviderShape = {
      ...app.provider,
      // The harness mounts no container helper, which a supervised exec needs.
      exec: (target, command) =>
        app.provider.exec(target, { ...command, env, raw: true }).pipe(
          Effect.tap(({ stdout }) =>
            Effect.sync(() => {
              answerBytes = Buffer.byteLength(stdout);
            }),
          ),
        ),
    };
    const landofile = LoadScopedLandofile.make({
      stage: "load-scoped",
      pendingSites: [],
      context: { appRoot: AbsolutePath.make(plan.root), env: {} },
      document: { name: plan.name, services: { [ServiceName.make("profiles")]: { type: "xhgui" } } },
    });
    const layer = Layer.mergeAll(
      Layer.succeed(
        UserAppResolver,
        UserAppResolver.of({ current: Effect.succeed(landofile), load: () => Effect.succeed(landofile) }),
      ),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          appliedPlansFor: () => Effect.die("unused"),
          select: () => Effect.succeed(provider),
          resolveAppliedPlan: () => Effect.succeed(plan),
          readAppliedPlanStrict: () => Effect.succeed(plan),
        }),
      ),
    );
    return {
      list: (limit = 20) => listProfiles(limit).pipe(Effect.provide(layer)),
      show: (id?: string, view: ProfileView = { by: "sort", sort: "self" }, limit = 25) =>
        showProfile({ id, view, limit }).pipe(Effect.provide(layer)),
    };
  };

  const request = async (path: string) =>
    (await app.exec("app", ["curl", "-sS", "--fail-with-body", `http://localhost${path}`])).stdout;

  const storage = async () =>
    (
      await app.exec("profiles", [
        "sh",
        "-c",
        "cd /var/lib/xhgui && ls -lnA --full-time && sha256sum xhgui.sqlite",
      ])
    ).stdout;

  beforeAll(async () => {
    if (socket === undefined) throw new Error("a live provider socket is required");
    app = await startProfiledApp({ socketPath: socket.socketPath, services, files });
    // XHGui creates its database on the first page view, so no profile is lost to a missing table.
    const ready = await app.exec("app", [
      "curl",
      "-sS",
      "--fail-with-body",
      "--retry",
      "60",
      "--retry-delay",
      "1",
      "--retry-all-errors",
      "http://profiles/",
      "http://localhost/slow.php?warm=1",
    ]);
    expect(ready).toMatchObject({ exitCode: 0 });
  }, START_TIMEOUT);

  afterAll(async () => {
    await app?.stop();
  }, 120_000);

  test("finds the slow function of the newest request, and leaves XHGui's storage as it was", async () => {
    expect(await request("/slow.php?customer=17")).toBe("slow");
    const before = await storage();

    const { runs, total } = await Effect.runPromise(profiles().list(1));
    const newest = await Effect.runPromise(profiles().show());
    const byId = await Effect.runPromise(profiles().show(runs[0]?.id, { by: "sort", sort: "wall" }, 2));

    expect(total).toBe(2);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ method: "GET", url: "/slow.php?customer=*" });
    expect(runs).toEqual([newest.run]);
    expect(newest.functions[0]?.name).toBe("find_recommendations");
    expect(newest.functions[0]?.selfWallMicroseconds).toBeGreaterThan(newest.run.wallMicroseconds / 2);
    expect(newest.functions.find(({ name }) => name === "quick_lookup")).toMatchObject({ calls: 2 });
    expect(byId.functions.map(({ name }) => name)).toEqual(["main()", "render_page"]);

    // The reader is root and XHGui is not: a file it left or changed would stop the next upload.
    expect(await storage()).toBe(before);
    await request("/slow.php?again=1");
    expect((await Effect.runPromise(profiles().list(1))).runs[0]?.url).toBe("/slow.php?again=*");
  }, 60_000);

  test("names the app function behind a slow internal one, and shows recursion as one function", async () => {
    expect(await request("/nested.php")).toBe("nested");

    const { run, functions } = await Effect.runPromise(profiles().show());
    const usleep = await Effect.runPromise(profiles().show(run.id, { by: "function", name: "USLEEP" }));
    const descend = await Effect.runPromise(profiles().show(run.id, { by: "function", name: "descend" }));

    expect(functions[0]).toMatchObject({ name: "usleep", calls: 2 });
    expect(functions.map(({ name }) => name)).toContain("class@anonymous::run");
    expect(functions.filter(({ name }) => /@[0-9]/u.test(name))).toEqual([]);
    expect(usleep.functions).toEqual(functions.slice(0, 1));
    expect(usleep.callers?.map(({ name, calls }) => [name, calls])).toEqual([
      ["wait_for_api", 1],
      ["pause_once", 1],
    ]);
    expect(descend.functions[0]).toMatchObject({ calls: 1501 });
    expect(descend.functions[0]?.wallMicroseconds).toBeLessThanOrEqual(run.wallMicroseconds);
    expect(descend.callers?.map(({ name }) => name)).toEqual(["main()"]);
    expect(descend.callees?.map(({ name }) => name)).toEqual(["wait_for_api"]);

    const unknown = profiles().show(run.id, { by: "function", name: "wait" });
    expect(await Effect.runPromise(Effect.flip(unknown))).toMatchObject({
      _tag: "ProfileFunctionNotFoundError",
      similar: ["wait_for_api"],
    });
  }, 60_000);

  test("shows a triggered script by its name and command, with recursion as one function", async () => {
    const script = [
      "env",
      "XHPROF_TRIGGER=1",
      "php",
      "/app/nested.php",
      "queue:work",
      "--password=s3cr3t-value",
    ];
    expect(await app.exec("app", script)).toMatchObject({ exitCode: 0, stdout: "nested", stderr: "" });

    const { runs } = await Effect.runPromise(profiles().list(1));
    const { run, functions } = await Effect.runPromise(profiles().show());
    const descend = await Effect.runPromise(profiles().show(run.id, { by: "function", name: "descend" }));

    expect(runs).toEqual([run]);
    expect(run).toMatchObject({ method: "CLI", url: "nested.php queue:work" });
    expect(Math.abs(Date.now() - Date.parse(run.startedAt))).toBeLessThan(60_000);
    expect(functions[0]).toMatchObject({ name: "usleep", calls: 2 });
    expect(descend.functions[0]).toMatchObject({ calls: 1501 });
    expect(descend.callers?.map(({ name }) => name)).toEqual(["main()"]);
  }, 60_000);

  test("returns only the functions asked for from a profile with tens of thousands", async () => {
    expect(await request("/large.php")).toBe("large");

    const { totalFunctions, functions } = await Effect.runPromise(profiles().show());

    expect(totalFunctions).toBeGreaterThan(60_000);
    expect(functions).toHaveLength(25);
    expect(answerBytes).toBeLessThan(20_000);
  }, 60_000);

  test("treats storage without runs as empty, and does not create it", async () => {
    const before = await storage();
    const missing = profiles({ XHGUI_PDO_DSN: "sqlite:/var/lib/xhgui/missing.sqlite" });
    const otherTable = profiles({ XHGUI_PDO_TABLE: 'no"such' });

    for (const { list, show } of [missing, otherTable]) {
      expect(await Effect.runPromise(list())).toEqual({ service: "profiles", total: 0, runs: [] });
      expect(await Effect.runPromise(Effect.flip(show()))).toMatchObject({ _tag: "ProfileNotFoundError" });
    }
    expect(await storage()).toBe(before);
  }, 30_000);

  test.each([
    ["pgsql:host=db;password=s3cr3t-value", "pgsql"],
    ["pgsql;host=db;password=s3cr3t-value", "unknown"],
    ["pgsql;password=s3cr3t-value;options=a:b", "unknown"],
  ])(
    "refuses the storage %s without repeating its credentials",
    async (dsn, storage) => {
      const failure = await Effect.runPromise(Effect.flip(profiles({ XHGUI_PDO_DSN: dsn }).list()));

      expect(failure).toMatchObject({ _tag: "ProfileStorageUnsupportedError", storage });
      expect(`${failure.message} ${JSON.stringify(failure)}`).not.toContain("s3cr3t-value");
    },
    30_000,
  );
});
