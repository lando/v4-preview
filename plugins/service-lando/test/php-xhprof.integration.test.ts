import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { ServiceConfig, ServiceName, URL_CHECK_USER_AGENT } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { php83ServiceType } from "../src/services/php.ts";
import { type ProfiledApp, startProfiledApp } from "./support/php-xhprof-live.ts";

const socket = resolveLiveProviderSocket();
const SECRET = "s3cr3t-value";
const START_TIMEOUT = 1_200_000;

const profiled = {
  type: "php:8.3",
  xhprof: true,
  composer: false,
  webroot: "/app/web",
  extensions: ["pcntl"],
};
const services = {
  app: { ...profiled, allowOverride: true },
  fpm: { ...profiled, via: "fpm" },
  replaced: { ...profiled, via: "fpm", webroot: "/app/custom" },
  triggered: { ...profiled, xhprof: "trigger" },
  zts: { ...profiled, type: "php:8.6", allowOverride: true },
  web: { type: "nginx", backend: "fpm", webroot: "/app/web" },
  profiles: { type: "xhgui", port: 8142 },
};

const files = {
  "web/index.php": "<?php function index_page() { echo 'home'; } index_page();",
  "web/shop.php": "<?php function shop_page() { echo 'shop'; } shop_page();",
  // Every way an app can still produce output or change the response while the request ends.
  "web/late.php": `<?php
session_start();
http_response_code(203);
header('X-App: kept');
class Late { function __destruct() { echo 'destructor;', session_status(), ';'; } }
$late = new Late;
register_shutdown_function(function () { echo 'shutdown;'; });
echo 'body;';`,
  // PHP ends these buffers after the last destructor, and only then saves the session.
  "web/buffers.php": `<?php
ini_set('session.use_strict_mode', '0');
session_id($_GET['id']);
session_start();
header('X-Seen: ' . ($_SESSION['written'] ?? 'nothing'));
if ($_GET['buffer'] === 'gzip') ini_set('zlib.output_compression', '1');
header('X-Buffers: ' . implode(',', ob_list_handlers()));
if (in_array($_GET['buffer'], ['plain', 'setting'], true)) {
    $_SESSION['written'] = 'by the page';
    if ($_GET['buffer'] === 'plain') ob_start();
    echo 'body';
    return;
}
ob_start(function (string $body) {
    $_SESSION['written'] = 'by the callback';
    header('X-Callback: ran');
    if ($_GET['buffer'] === 'throws') throw new RuntimeException('from the callback');
    return strtoupper($body);
}, 0, $_GET['buffer'] === 'fixed' ? 0 : PHP_OUTPUT_HANDLER_STDFLAGS);
ob_start();
echo 'body';`,
  // One of these two sets it on Apache, the other on PHP-FPM.
  "web/buffered/.htaccess": "php_value output_buffering 4096\n",
  "web/buffered/.user.ini": "output_buffering = 4096\n",
  "web/buffered/index.php": "<?php require '../buffers.php';",
  "web/fatal.php": "<?php function before_fatal() { echo 'before;'; undefined_function(); } before_fatal();",
  "web/secret.php": `<?php
function check_login($password) { return $password; }
check_login($_POST['password'] ?? '');
setcookie('issued', '${SECRET}');
putenv('ISSUED=${SECRET}');
echo 'ok';`,
  "web/large.php": `<?php
for ($c = 0; $c < 60000; $c += 2000) {
    $source = '';
    for ($i = $c; $i < $c + 2000; $i++) $source .= "function large_function_number_$i() {}";
    eval($source);
    for ($i = $c; $i < $c + 2000; $i++) ("large_function_number_$i")();
}
echo 'large';`,
  "scripts/normal.php": "<?php function script_work() { return 1; } script_work(); echo 'out';",
  "scripts/exits.php": "<?php echo 'out'; exit(3);",
  "scripts/fatal.php": "<?php echo 'out'; undefined_function();",
  "scripts/throws.php": "<?php echo 'out'; throw new RuntimeException('thrown');",
  "scripts/forks.php": `<?php
$child = pcntl_fork();
if ($child === 0) { echo 'child;'; exit(4); }
pcntl_waitpid($child, $status);
echo 'parent;', pcntl_wexitstatus($status);`,
  "scripts/untouched.php":
    "<?php var_dump(function_exists('xhprof_enable'), class_exists('Lando\\XhprofCollector', false));",
  "custom/index.php": "<?php echo 'custom';",
  "custom/.user.ini": "auto_prepend_file = /app/custom/prepend.php\n",
  "custom/prepend.php": "<?php",
};

/** Where each PHP server answers, and the container that asks it. */
const sites = {
  "Apache on PHP 8.3": { service: "app", origin: "http://localhost" },
  "nginx and PHP-FPM": { service: "fpm", origin: "http://web" },
  "Apache on PHP 8.6, thread-safe": { service: "zts", origin: "http://localhost" },
} as const;
const starting = { service: "triggered", origin: "http://localhost" } as const;
type Site = { readonly service: keyof typeof services; readonly origin: string };

describe.skipIf(socket === undefined)("PHP profiling — live provider", () => {
  let app: ProfiledApp;

  beforeAll(async () => {
    if (socket === undefined) throw new Error("a live provider socket is required");
    app = await startProfiledApp({ socketPath: socket.socketPath, services, files });
    // XHGui first: it creates its database, and the page answers once that works.
    for (const [service, url] of [
      ["app", "http://profiles:8142/"] as const,
      ...[...Object.values(sites), starting].map(
        (site) => [site.service, `${site.origin}/index.php`] as const,
      ),
    ]) {
      const ready = await app.exec(service, [
        ...["curl", "-sS", "--fail-with-body", "--retry", "60", "--retry-delay", "1", "--retry-all-errors"],
        url,
      ]);
      expect({ url, ...ready }).toMatchObject({ url, exitCode: 0 });
    }
  }, START_TIMEOUT);

  afterAll(async () => {
    await app?.stop();
  }, 120_000);

  const request = async (site: Site, path: string, args: ReadonlyArray<string> = []) => {
    const { stdout } = await app.exec(site.service, ["curl", "-si", ...args, `${site.origin}${path}`]);
    const [head = "", ...body] = stdout.split("\r\n\r\n");
    return { status: head.split(" ")[1], head, body: body.join("\r\n\r\n") };
  };

  const lando = async (service: string, ...args: ReadonlyArray<string>) => {
    const config: Readonly<Record<string, unknown>> = services[service as keyof typeof services];
    const { tooling } = await Effect.runPromise(
      php83ServiceType.resolve({
        name: service,
        service: Schema.decodeUnknownSync(ServiceConfig)(config),
        appRoot: "/srv/apps/xhprof",
        appName: "xhprof",
        metadata: { resolvedAt: "2026-12-24T00:00:00Z", source: "php-xhprof.integration.test", runtime: 4 },
      }),
    );
    const command = tooling?.xhprof?.cmd;
    if (!Array.isArray(command)) throw new Error(`${service} contributes no xhprof command`);
    return app.exec(service, [...command.map(String), ...args]);
  };

  const query = async (sql: string): Promise<string> => {
    const { exitCode, stdout, stderr } = await app.exec("profiles", [
      "php",
      "-r",
      "echo (new PDO('sqlite:/var/lib/xhgui/xhgui.sqlite'))->query($argv[1])->fetchColumn();",
      "--",
      sql,
    ]);
    if (exitCode !== 0) throw new Error(`reading XHGui's database failed: ${stderr}`);
    return stdout.trim();
  };

  const stored = async (path: string) =>
    Number(await query(`select count(*) from results where simple_url = '${path}'`));

  /** PHP-FPM answers before it uploads, so a profile can arrive just after the response. */
  const storedReaches = async (path: string, count: number) => {
    for (let attempt = 0; attempt < 40 && (await stored(path)) < count; attempt++) await Bun.sleep(250);
    return stored(path);
  };

  test.each(Object.entries(sites))(
    "shows a request's functions in XHGui and keeps the response intact: %s",
    async (_name, site) => {
      const before = await stored("/shop.php");

      expect((await request(site, "/shop.php")).body).toBe("shop");

      expect(await storedReaches("/shop.php", before + 1)).toBe(before + 1);
      const profile = await query(
        "select profile from results where simple_url = '/shop.php' order by request_ts_micro desc limit 1",
      );
      expect(profile).toContain("main()==>shop_page");
      expect(profile).not.toContain("XhprofCollector");
    },
    60_000,
  );

  test.each(Object.entries(sites))(
    "changes nothing the app sends while a request ends or fails: %s",
    async (_name, site) => {
      const { service } = site;
      const answers = async () => ({
        late: await request(site, "/late.php", ["-H", "Cookie: PHPSESSID=fixed"]),
        fatal: await request(site, "/fatal.php"),
      });
      // PHP 8.6 replaces the session id a client made up, so it differs on every request.
      const comparable = ({ head, body }: { head: string; body: string }) => [
        head.replace(/^Date:.*$/imu, "").replace(/PHPSESSID=\w+/u, "PHPSESSID="),
        body,
      ];

      const profiledAnswers = await answers();
      await lando(service, "off");
      const plainAnswers = await answers();
      await lando(service, "on");

      expect(profiledAnswers.late.status).toBe("203");
      expect(profiledAnswers.late.body).toBe("body;shutdown;destructor;2;");
      expect(profiledAnswers.fatal.body).toContain("before;");
      expect(comparable(profiledAnswers.late)).toEqual(comparable(plainAnswers.late));
      expect(comparable(profiledAnswers.fatal)).toEqual(comparable(plainAnswers.fatal));
      expect(await storedReaches("/fatal.php", 1)).toBeGreaterThan(0);
    },
    60_000,
  );

  /** Every way to ask for one profile. The bare name works too, and none of them shows in XHGui. */
  const triggers: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ["/shop.php?page=2&XHPROF_TRIGGER=1", []],
    ["/shop.php?XHPROF%5FTRIGGER&page=2", []],
    ["/shop.php?XHPROF_TRIGGER[]=1&page=2", ["--globoff"]],
    ["/shop.php?page=2&+XHPROF.TRIGGER[a][b]=1", ["--globoff"]],
    ["/shop.php?page=2", ["-d", "XHPROF_TRIGGER=1"]],
    ["/shop.php?page=2", ["-H", "Cookie: XHPROF_TRIGGER=1"]],
  ];

  /** Sends requests that must leave no run, then one that must, so an upload that is only late cannot hide. */
  const onlyTriggered = async (site: Site, unwanted: ReadonlyArray<ReadonlyArray<string>>) => {
    const before = await stored("/shop.php");
    for (const args of unwanted) expect((await request(site, "/shop.php", args)).body).toBe("shop");
    for (const [path, args] of triggers) expect((await request(site, path, args)).body).toBe("shop");
    expect(await storedReaches("/shop.php", before + triggers.length)).toBe(before + triggers.length);
    expect(
      await query(
        `select group_concat(distinct url) from (select url from results where simple_url = '/shop.php' order by request_ts_micro desc limit ${triggers.length})`,
      ),
    ).toBe("/shop.php?page=*");
  };

  test.each(Object.entries(sites))(
    "off profiles only the requests that carry the trigger, and on profiles every request: %s",
    async (_name, site) => {
      const off = await lando(site.service, "off");
      expect(off.stdout).toContain("is off");
      expect(off.stdout).toContain("XHProf is on again after Lando recreates this container.");
      await onlyTriggered(site, [[], ["-H", "XHPROF_TRIGGER: 1"], ["-H", "XHPROF-TRIGGER: 1"]]);

      const on = await lando(site.service, "on");
      expect(on.stdout).toContain("is on");
      expect(on.stdout).not.toContain("recreates");
      const before = await stored("/shop.php");
      await request(site, "/shop.php");
      expect(await storedReaches("/shop.php", before + 1)).toBe(before + 1);
    },
    60_000,
  );

  test("xhprof: trigger starts off, and switches on and off", async () => {
    expect((await lando("triggered", "status")).stdout).toContain("is off");
    await onlyTriggered(starting, [[]]);

    expect((await lando("triggered", "on")).stdout).toContain("XHProf is off again after Lando recreates");
    const before = await stored("/shop.php");
    await request(starting, "/shop.php");
    expect(await storedReaches("/shop.php", before + 1)).toBe(before + 1);

    expect((await lando("triggered", "off")).stdout).not.toContain("recreates");
    await onlyTriggered(starting, [[]]);
  }, 60_000);

  test.each(Object.entries(sites))(
    "leaves out Lando's own URL check unless it is triggered: %s",
    async (_name, site) => {
      await onlyTriggered(site, [["-A", URL_CHECK_USER_AGENT]]);
      const before = await stored("/shop.php");
      await request(site, "/shop.php?XHPROF_TRIGGER=1", ["-A", URL_CHECK_USER_AGENT]);
      expect(await storedReaches("/shop.php", before + 1)).toBe(before + 1);
    },
    60_000,
  );

  const script = (service: Site["service"], file: string, ...args: ReadonlyArray<string>) =>
    app.exec(service, ["env", "XHPROF_TRIGGER=1", "php", `/app/scripts/${file}`, ...args]);

  describe.each(["app", "fpm", "zts"] as const)("scripts in %s", (service) => {
    test.each([
      ["normal.php", { exitCode: 0, stdout: "out", stderr: "" }],
      ["exits.php", { exitCode: 3, stdout: "out", stderr: "" }],
      ["forks.php", { exitCode: 0, stdout: "child;parent;4", stderr: "" }],
    ])(
      "%s keeps its output and exit code, and leaves one run",
      async (file, expected) => {
        const before = await stored(file);

        expect(await script(service, file)).toMatchObject(expected);

        expect(await stored(file)).toBe(before + 1);
      },
      60_000,
    );

    test.each(["fatal.php", "throws.php"])(
      "%s still saves its run and exits 255",
      async (file) => {
        const before = await stored(file);
        const plain = await app.exec(service, ["php", `/app/scripts/${file}`]);

        expect(await script(service, file)).toEqual(plain);

        expect(plain.exitCode).toBe(255);
        expect(await stored(file)).toBe(before + 1);
      },
      60_000,
    );
  });

  test("a script's run is named after the script and its command, and carries nothing else", async () => {
    for (const args of [["cache:rebuild", "--uri=x", SECRET], ["cr"], [SECRET], ["--password", SECRET], []])
      expect(await script("app", "normal.php", ...args)).toMatchObject({ exitCode: 0, stdout: "out" });

    expect(await query("select count(*) from results where url = 'normal.php cache:rebuild'")).toBe("1");
    expect(await query("select count(*) from results where url = 'normal.php cr'")).toBe("1");
    expect((await app.exec("profiles", ["grep", "-rlaF", SECRET, "/var/lib/xhgui"])).stdout).toBe("");
    const server: unknown = JSON.parse(
      await query("select SERVER from results where url = 'normal.php cr' limit 1"),
    );
    expect(server).toEqual({
      REQUEST_METHOD: "CLI",
      SCRIPT_NAME: "/app/scripts/normal.php",
      REQUEST_TIME: expect.any(Number),
      REQUEST_TIME_FLOAT: expect.any(Number),
    });
    const list = await app.exec("profiles", ["wget", "-qO-", "http://127.0.0.1:8142/"]);
    expect(list.stdout).toContain("normal.php cr");
  }, 60_000);

  test("leaves every other PHP command alone, and code without a script file", async () => {
    const before = await query("select count(*) from results");
    const untouched = "bool(true)\nbool(false)\n";

    for (const env of [[], ["XHPROF_TRIGGER="]])
      expect(await app.exec("app", ["env", ...env, "php", "/app/scripts/untouched.php"])).toEqual({
        exitCode: 0,
        stdout: untouched,
        stderr: "",
      });
    for (const command of ["php -r 'echo 1;'", "echo '<?php echo 1;' | php", "echo 'echo 1;' | php -a"]) {
      const plain = await app.exec("app", ["sh", "-c", command]);
      expect(await app.exec("app", ["env", "XHPROF_TRIGGER=1", "sh", "-c", command])).toEqual(plain);
    }

    expect(await query("select count(*) from results")).toBe(before);
  }, 60_000);

  const buffers = ["plain", "setting", "removable", "fixed", "gzip", "throws"] as const;
  const bufferPage = (buffer: string) => (buffer === "setting" ? "/buffered/index.php" : "/buffers.php");

  test.each(
    Object.entries(sites).flatMap(([name, site]) => buffers.map((buffer) => [name, buffer, site] as const)),
  )(
    "keeps the response and the session of an app with an open output buffer: %s, %s",
    async (_name, buffer, site) => {
      const visits = async (id: string) => {
        const page = `${bufferPage(buffer)}?buffer=${buffer}&id=${buffer}-${id}`;
        const visit = async () => {
          const { status, head, body } = await request(site, page, ["--compressed"]);
          return { status, body, headers: head.replace(/^(?:Date:.*|.*PHPSESSID=.*)$/gimu, "") };
        };
        return [await visit(), await visit()];
      };

      const before = await stored(bufferPage(buffer));
      const profiledVisits = await visits("profiled");
      expect(await storedReaches(bufferPage(buffer), before + 2)).toBe(before + 2);
      await lando(site.service, "off");
      const plainVisits = await visits("plain");
      await lando(site.service, "on");

      expect(profiledVisits).toEqual(plainVisits);
      const ownsCallback = buffer !== "plain" && buffer !== "setting";
      expect(profiledVisits[1]?.headers).toContain(`X-Seen: by the ${ownsCallback ? "callback" : "page"}`);
      if (buffer !== "throws") expect(profiledVisits[1]?.body).toBe(ownsCallback ? "BODY" : "body");
      if (buffer === "setting")
        expect(profiledVisits[1]?.headers).toContain("X-Buffers: default output handler");
      if (buffer === "gzip") expect(profiledVisits[1]?.headers).toMatch(/content-encoding: gzip/iu);
    },
    60_000,
  );

  test("status refuses other words", async () => {
    const unknown = await lando("app", "sideways");
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.stdout).toContain("lando xhprof status");
  }, 60_000);

  test.each(["app", "fpm", "zts"])(
    "status confirms the collector in a web request and reaches XHGui: %s",
    async (service) => {
      const { exitCode, stdout } = await lando(service, "status");
      expect((await lando(service)).stdout).toBe(stdout);

      expect(exitCode).toBe(0);
      expect(stdout).toContain(`Service: ${service}`);
      expect(stdout).toContain("Collector: loaded in web requests");
      expect(stdout).toContain("XHGui: reachable");
    },
    30_000,
  );

  test("status names the app's own setting that replaced the collector", async () => {
    const fpm = await lando("replaced", "status");
    expect(fpm.stdout).toContain("Collector: not running");
    expect(fpm.stdout).toContain("/app/custom/.user.ini");
    expect(fpm.stdout).toContain("/app/custom/prepend.php");

    const htaccess = "/app/web/.htaccess";
    await app.exec("app", [
      "sh",
      "-c",
      `echo 'php_value auto_prepend_file /app/custom/prepend.php' > ${htaccess}`,
    ]);
    try {
      const apache = await lando("app", "status");
      expect(apache.stdout).toContain("Collector: not running");
      expect(apache.stdout).toContain(htaccess);
    } finally {
      await app.exec("app", ["rm", htaccess]);
    }
  }, 60_000);

  test.each(Object.entries(sites).slice(0, 2))(
    "never sends a secret to XHGui: %s",
    async (_name, site) => {
      const before = await stored("/secret.php");

      const response = await request(site, `/secret.php?token=${SECRET}&list[]=${SECRET}&${SECRET}`, [
        ...["-H", `Authorization: Bearer ${SECRET}`],
        ...["-H", `X-Api-Key: ${SECRET}`],
        ...["-H", `Referer: http://localhost/?t=${SECRET}`],
        ...["-H", `Cookie: session=${SECRET}`],
        ...["-u", `user:${SECRET}`],
        ...["-d", `password=${SECRET}`],
      ]);

      expect(response.body).toBe("ok");
      expect(await storedReaches("/secret.php", before + 1)).toBe(before + 1);
      const leaks = await app.exec("profiles", ["grep", "-rlaF", SECRET, "/var/lib/xhgui"]);
      expect(leaks.stdout).toBe("");
      expect(await query("select url from results where simple_url = '/secret.php' limit 1")).toBe(
        "/secret.php?token=*&list[]=*&*",
      );
    },
    60_000,
  );

  test("stores a profile of tens of thousands of functions", async () => {
    const response = await request(sites["Apache on PHP 8.3"], "/large.php");

    expect(response.body).toBe("large");
    expect(await storedReaches("/large.php", 1)).toBe(1);
    expect(
      Number(await query("select length(profile) from results where simple_url = '/large.php'")),
    ).toBeGreaterThan(1_000_000);
  }, 120_000);

  test("XHGui takes uploads from the app network and refuses those the router forwards", async () => {
    const profile = JSON.stringify({
      profile: { "main()": { ct: 1, wt: 1, cpu: 1, mu: 1, pmu: 1 } },
      meta: {
        url: "/forged",
        simple_url: "/forged",
        get: {},
        env: {},
        SERVER: { REQUEST_TIME: 1, REQUEST_TIME_FLOAT: 1.1 },
        request_ts_micro: { sec: 1, usec: 1 },
      },
    });
    const upload = async (path: string, ...headers: ReadonlyArray<string>) => {
      const { stdout } = await app.exec("app", [
        ...["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--path-as-is"],
        ...["Content-Type: application/json", ...headers].flatMap((header) => ["-H", header]),
        ...["-d", profile, `http://profiles:8142${path}`],
      ]);
      return stdout;
    };
    // The router replaces a client's own X-Forwarded-Host with the hostname that was asked for.
    const routed = "X-Forwarded-Host: profiles.demo.lndo.site";

    for (const path of ["/run/import", "/run/%69mport", "/index.php/run/import", "//run/import"])
      expect(await upload(path, routed)).toBe("403");
    expect(await stored("/forged")).toBe(0);

    expect(await upload("/run/import")).toBe("200");
    expect(await stored("/forged")).toBe(1);
  }, 60_000);

  test("XHGui's healthcheck page fails when its storage does", async () => {
    const healthcheck = app.plan.services[ServiceName.make("profiles")]?.healthcheck;
    if (healthcheck?.kind !== "command" || !Array.isArray(healthcheck.command))
      throw new Error("Expected a command healthcheck for XHGui");
    const probe = healthcheck.command;
    const inStorage = (command: string) =>
      app.exec("profiles", ["sh", "-c", `cd /var/lib/xhgui && ${command}`]);

    expect(await app.exec("profiles", probe)).toMatchObject({ exitCode: 0 });
    // Rename over the database so a scheduled probe never sees it missing.
    expect(
      await inStorage(
        "printf 'invalid SQLite fixture\\n' > invalid && ln xhgui.sqlite saved && mv invalid xhgui.sqlite",
      ),
    ).toMatchObject({ exitCode: 0 });
    try {
      expect((await app.exec("profiles", probe)).exitCode).not.toBe(0);
    } finally {
      expect(await inStorage("mv saved xhgui.sqlite")).toMatchObject({ exitCode: 0 });
    }
    expect(await app.exec("profiles", probe)).toMatchObject({ exitCode: 0 });
  }, 30_000);

  test("PHP-FPM answers before the upload unless an open buffer has its own callback", async () => {
    const seconds = async (buffer: string) => {
      const { stdout } = await app.exec("fpm", [
        ...["curl", "-s", "-o", "/dev/null", "-w", "%{time_total}"],
        `http://web${bufferPage(buffer)}?buffer=${buffer}&id=wait-${buffer}`,
      ]);
      return Number(stdout);
    };
    // A stopped XHGui takes the connection and never replies, so every upload lasts its full 3 seconds.
    await app.exec("profiles", ["pkill", "-STOP", "nginx"]);
    try {
      expect(await seconds("plain")).toBeLessThan(2.5);
      expect(await seconds("setting")).toBeLessThan(2.5);
      expect(await seconds("removable")).toBeGreaterThan(2.9);
    } finally {
      await app.exec("profiles", ["pkill", "-CONT", "nginx"]);
    }
  }, 60_000);

  // Last: it stops the XHGui service the other tests read.
  test("keeps serving while XHGui is stopped", async () => {
    await app.stopService("profiles");

    for (const site of Object.values(sites)) {
      const response = await request(site, "/shop.php", ["--max-time", "5"]);
      expect(response.status).toBe("200");
      expect(response.body).toBe("shop");
    }

    for (const service of ["app", "fpm"] as const) {
      const failed = await script(service, "exits.php");
      expect(failed).toMatchObject({ exitCode: 3, stdout: "out" });
      expect(failed.stderr).toMatch(/^[^\n]*Lando did not save this profile to XHGui at [^\n]*\n$/u);
    }

    const status = await lando("app", "status");
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toContain("XHGui: not reachable");
    expect(status.stdout).toContain("lando start -s profiles");
  }, 60_000);
});
