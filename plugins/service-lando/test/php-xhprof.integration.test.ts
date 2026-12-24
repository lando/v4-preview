import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { ServiceConfig } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { php83ServiceType } from "../src/services/php.ts";
import { type ProfiledApp, startProfiledApp } from "./support/php-xhprof-live.ts";

const socket = resolveLiveProviderSocket();
const SECRET = "s3cr3t-value";
const START_TIMEOUT = 1_200_000;

const profiled = { type: "php:8.3", xhprof: true, composer: false, webroot: "/app/web" };
const services = {
  app: { ...profiled, allowOverride: true },
  fpm: { ...profiled, via: "fpm" },
  replaced: { ...profiled, via: "fpm", webroot: "/app/custom" },
  zts: { ...profiled, type: "php:8.6" },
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
type Site = (typeof sites)[keyof typeof sites];

describe.skipIf(socket === undefined)("PHP profiling — live provider", () => {
  let app: ProfiledApp;

  beforeAll(async () => {
    if (socket === undefined) throw new Error("a live provider socket is required");
    app = await startProfiledApp({ socketPath: socket.socketPath, services, files });
    // XHGui first: it creates its database, and the page answers once that works.
    for (const [service, url] of [
      ["app", "http://profiles:8142/"] as const,
      ...Object.values(sites).map((site) => [site.service, `${site.origin}/index.php`] as const),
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

  test("switches off and on again without a restart, and refuses other words", async () => {
    const site = sites["Apache on PHP 8.3"];

    const off = await lando("app", "off");
    const before = await stored("/shop.php");
    await request(site, "/shop.php");
    expect(off.stdout).toContain("disabled");
    expect(await stored("/shop.php")).toBe(before);

    const on = await lando("app", "on");
    await request(site, "/shop.php");
    expect(on.stdout).toContain("enabled");
    expect(await storedReaches("/shop.php", before + 1)).toBe(before + 1);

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
    const page = ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8142/"];
    expect((await app.exec("profiles", page)).exitCode).toBe(0);

    await app.exec("profiles", ["mv", "/var/lib/xhgui/xhgui.sqlite", "/var/lib/xhgui/saved"]);
    await app.exec("profiles", ["mkdir", "/var/lib/xhgui/xhgui.sqlite"]);
    try {
      expect((await app.exec("profiles", page)).exitCode).not.toBe(0);
    } finally {
      await app.exec("profiles", ["rmdir", "/var/lib/xhgui/xhgui.sqlite"]);
      await app.exec("profiles", ["mv", "/var/lib/xhgui/saved", "/var/lib/xhgui/xhgui.sqlite"]);
    }
  }, 30_000);

  // Last: it stops the XHGui service the other tests read.
  test("keeps serving while XHGui is stopped", async () => {
    await app.stopService("profiles");

    for (const site of Object.values(sites)) {
      const response = await request(site, "/shop.php", ["--max-time", "5"]);
      expect(response.status).toBe("200");
      expect(response.body).toBe("shop");
    }

    const status = await lando("app", "status");
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toContain("XHGui: not reachable");
    expect(status.stdout).toContain("lando start -s profiles");
  }, 60_000);
});
