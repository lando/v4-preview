import { describe, expect, test } from "bun:test";
import { effectiveLeaves } from "../src/claims.ts";
import { lowerCatalogCommon } from "../src/lower-catalog-common.ts";
import type { ServiceLoweringContext } from "../src/lowering-contract.ts";
import { testPorts } from "./fixtures/test-ports.ts";

const ctx: ServiceLoweringContext = {
  serviceFacts: testPorts().serviceFacts,
  serviceName: "app",
  keyPath: ["services", "app"],
  fallbackSourceId: "base",
  occurrenceAt: () => undefined,
  topLevel: { excludes: [], includes: [] },
};

type CredentialFinding = ["dropped" | "needs-review" | "unsupported", Array<string | number>];

type CredentialCase = {
  readonly type: string;
  readonly creds: unknown;
  readonly emitted: Readonly<Record<string, string>> | undefined;
  readonly findings: CredentialFinding[];
};

describe("lowerCatalogCommon", () => {
  const credentialCases: ReadonlyArray<CredentialCase> = [
    ...["mysql:8.0", "mariadb:11.4"].map(
      (type): CredentialCase => ({
        type,
        creds: { user: "app", password: "secret", database: "app" },
        emitted: { user: "app", password: "secret", database: "app" },
        findings: [],
      }),
    ),
    ...["redis:7", "node:22"].map(
      (type): CredentialCase => ({
        type,
        creds: { user: "app", password: "secret", database: "app" },
        emitted: undefined,
        findings: ["user", "password", "database"].map(
          (key): CredentialFinding => ["dropped", [...ctx.keyPath, "creds", key]],
        ),
      }),
    ),
    {
      type: "mongodb:7",
      creds: { user: "app", password: "secret", database: "app" },
      emitted: { user: "app", password: "secret", database: "app" },
      findings: [],
    },
    // Lando 3 always signed in to these as one user, whatever the app set.
    {
      type: "phpmyadmin:5",
      creds: { user: "root", password: "secret" },
      emitted: undefined,
      findings: [
        ["dropped", [...ctx.keyPath, "creds", "user"]],
        ["dropped", [...ctx.keyPath, "creds", "password"]],
      ],
    },
    {
      type: "postgres:16",
      creds: { user: "app", password: "secret", database: "app" },
      emitted: { database: "app" },
      findings: [
        ["dropped", [...ctx.keyPath, "creds", "user"]],
        ["dropped", [...ctx.keyPath, "creds", "password"]],
      ],
    },
    {
      type: "mssql:2022",
      creds: { user: "app", password: "secret", database: "app" },
      emitted: { password: "secret" },
      findings: [
        ["dropped", [...ctx.keyPath, "creds", "user"]],
        ["dropped", [...ctx.keyPath, "creds", "database"]],
      ],
    },
    { type: "mysql:8.0", creds: {}, emitted: undefined, findings: [] },
    {
      type: "mysql:8.0",
      creds: "secret",
      emitted: undefined,
      findings: [["unsupported", [...ctx.keyPath, "creds"]]],
    },
    {
      type: "mysql:8.0",
      creds: { password: { nested: 42 }, user: "app", extra: "ignored" },
      emitted: { user: "app" },
      findings: [
        ["unsupported", [...ctx.keyPath, "creds", "password"]],
        ["dropped", [...ctx.keyPath, "creds", "extra"]],
      ],
    },
    {
      type: "redis:7",
      creds: { password: { nested: 42 } },
      emitted: undefined,
      findings: [["dropped", [...ctx.keyPath, "creds", "password"]]],
    },
    {
      type: "mysql:8.0",
      creds: { user: "app", password: 5566, database: null },
      emitted: { user: "app", password: "5566" },
      findings: [],
    },
    // The images Lando 4 runs create no user without a password.
    ...[null, ""].map(
      (password): CredentialCase => ({
        type: "mysql:8.0",
        creds: { user: "app", password },
        emitted: { user: "app" },
        findings: [["needs-review", [...ctx.keyPath, "creds", "password"]]],
      }),
    ),
  ];

  test.each(credentialCases)(
    "accounts for credential leaves exactly once on $type with $creds",
    ({ type, creds, emitted, findings }) => {
      const result = lowerCatalogCommon({ type, creds }, ctx);

      expect(result.patch).toEqual({ type, ...(emitted === undefined ? {} : { creds: emitted }) });
      expect(result.diagnostics.map(({ kind, keyPath }) => [kind, keyPath])).toEqual(findings);
      expect(
        result.claims
          ?.filter((path) => path[0] === "creds")
          .map((path) => JSON.stringify(path))
          .sort(),
      ).toEqual(
        effectiveLeaves(creds, ["creds"])
          .map((path) => JSON.stringify(path))
          .sort(),
      );
    },
  );

  test.each([undefined, ".", "./", "", "././", ".///"])(
    "translates Tomcat webroot %s to the ROOT webapp",
    (webroot) => {
      // Given: a versioned Tomcat service using an app-root source directory.
      const service = { type: "tomcat:10", ...(webroot === undefined ? {} : { webroot }) };
      // When: the service is lowered.
      const result = lowerCatalogCommon(service, ctx);
      // Then: only the legacy ROOT webapp is selected, with review required for other deployments.
      expect(result.patch).toEqual({ type: "tomcat:10", webroot: "webapps/ROOT" });
      expect(result.blocked).toBeUndefined();
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          kind: "needs-review",
          keyPath: [...ctx.keyPath, webroot === undefined ? "type" : "webroot"],
        }),
      ]);
    },
  );

  test("translates Tomcat webroot when it names a relative build directory", () => {
    // Given / When: Lando 3 uses a build directory as its webroot base.
    const result = lowerCatalogCommon({ type: "tomcat:10", webroot: "target/app" }, ctx);
    // Then: translation selects its ROOT webapp and reports lost multi-webapp deployment.
    expect(result.patch).toEqual({ type: "tomcat:10", webroot: "target/app/webapps/ROOT" });
    expect(result.blocked).toBeUndefined();
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        kind: "needs-review",
        keyPath: [...ctx.keyPath, "webroot"],
        message:
          "Lando 4 serves only the ROOT webapp at /; other webapps or WAR files under target/app/webapps are not deployed.",
      }),
    ]);
  });

  test.each(["/site", "//site//./", "./target/../site/"])(
    "normalizes Tomcat source webroot %s",
    (webroot) => {
      // Given / When: a relative or absolute-looking legacy source path is lowered.
      const result = lowerCatalogCommon({ type: "tomcat:10", webroot }, ctx);
      // Then: the source path remains app-relative and only its ROOT webapp is deployed.
      expect(result.patch).toEqual({ type: "tomcat:10", webroot: "site/webapps/ROOT" });
      expect(result.diagnostics).toEqual([
        expect.objectContaining({ kind: "needs-review", keyPath: [...ctx.keyPath, "webroot"] }),
      ]);
    },
  );

  const cases: ReadonlyArray<{
    readonly name: string;
    readonly service: Record<string, unknown>;
    readonly patch: Readonly<Record<string, unknown>>;
    readonly kinds: readonly string[];
  }> = [
    {
      name: "partial credentials lower member by member",
      service: { type: "mysql:8.0", creds: { password: "app-secret" } },
      patch: { type: "mysql:8.0", creds: { password: "app-secret" } },
      kinds: [],
    },
    {
      name: "a malformed credential member keeps its diagnostic",
      service: { type: "mysql:8.0", creds: { password: { nested: 42 } } },
      patch: { type: "mysql:8.0" },
      kinds: ["unsupported"],
    },
    {
      name: "unpinned MySQL publication",
      service: {
        type: "mysql:8.0",
        portforward: true,
        creds: { user: "app", password: "secret", database: "app" },
      },
      patch: {
        type: "mysql:8.0",
        ports: ["3306"],
        creds: { user: "app", password: "secret", database: "app" },
      },
      kinds: ["rewritten"],
    },
    {
      name: "numeric MariaDB host port",
      service: { type: "mariadb:11.4", portforward: 3307 },
      patch: { type: "mariadb:11.4", ports: ["3307:3306"] },
      kinds: ["rewritten"],
    },
    {
      name: "string MariaDB host port",
      service: { type: "mariadb:11.4", portforward: "3308" },
      patch: { type: "mariadb:11.4", ports: ["3308:3306"] },
      kinds: ["rewritten"],
    },
    {
      name: "disabled publication",
      service: { type: "mysql:8.0", portforward: false },
      patch: { type: "mysql:8.0" },
      kinds: [],
    },
    {
      name: "publication with the default PHP listener",
      service: { type: "php:8.3", portforward: true },
      patch: { type: "php:8.3", ports: ["80"] },
      kinds: ["rewritten"],
    },
    {
      name: "PHP config slots",
      service: {
        type: "php:8.3",
        config: {
          php: "config/php.ini",
          vhosts: "config/default.conf",
          pool: "config/pool.conf",
          server: "config/apache.conf",
        },
      },
      patch: {
        type: "php:8.3",
        configFiles: { php: "config/php.ini" },
        mounts: [
          {
            type: "bind",
            source: "config/pool.conf",
            target: "/usr/local/etc/php-fpm.d/zz-lando.conf",
            readOnly: true,
          },
          {
            type: "bind",
            source: "config/default.conf",
            target: "/etc/apache2/sites-enabled/000-default.conf",
            readOnly: true,
          },
        ],
        build: {
          artifact: [
            {
              user: "root",
              run: expect.stringMatching(/a2enmod headers expires/u),
            },
          ],
        },
      },
      // Lando 3 had no server file for PHP with Apache.
      kinds: ["rewritten", "rewritten", "dropped", "rewritten"],
    },
    {
      name: "nginx server and vhosts files, which Lando 4 would not serve",
      service: {
        type: "nginx",
        config: {
          server: "config/nginx.conf",
          vhosts: "config/default.conf",
          params: "config/fastcgi_params",
        },
      },
      patch: { type: "nginx" },
      kinds: ["needs-review", "needs-review", "dropped"],
    },
    {
      name: "Apache server and vhosts files",
      service: { type: "apache", config: { server: "config/httpd.conf", vhosts: "config/default.conf" } },
      patch: {
        type: "apache",
        mounts: [
          {
            type: "bind",
            source: "config/default.conf",
            target: "/usr/local/apache2/conf/extra/httpd-vhosts.conf",
            readOnly: true,
          },
        ],
        build: {
          artifact: [
            {
              user: "root",
              run: expect.stringContaining("Include conf/extra/httpd-vhosts.conf"),
            },
          ],
        },
      },
      kinds: ["needs-review", "rewritten"],
    },
    {
      name: "phpMyAdmin config mount",
      service: { type: "phpmyadmin:5", config: { config: "config/phpmyadmin.php" } },
      patch: {
        type: "phpmyadmin:5",
        mounts: [
          {
            type: "bind",
            source: "config/phpmyadmin.php",
            target: "/etc/phpmyadmin/config.user.inc.php",
            readOnly: true,
          },
        ],
      },
      kinds: ["rewritten"],
    },
    {
      name: "Solr config directory",
      service: { type: "solr:9", config: { dir: "config/solr" } },
      patch: { type: "solr:9", configFiles: { dir: "config/solr" } },
      kinds: ["rewritten"],
    },
    {
      name: "internal SSL port",
      service: { type: "nginx", ssl: 3000, sslExpose: false },
      patch: { type: "nginx", tls: { cert: true } },
      kinds: [],
    },
    {
      name: "published SSL port",
      service: { type: "nginx", ssl: 3000, sslExpose: true },
      patch: {
        type: "nginx",
        tls: { cert: true },
      },
      kinds: ["needs-review"],
    },
    {
      name: "sport string",
      service: { type: "nginx", sport: "8443" },
      patch: { type: "nginx" },
      kinds: ["dropped"],
    },
    {
      name: "sport overrides SSL port",
      service: { type: "nginx", ssl: 3000, sport: "8443", sslExpose: true },
      patch: {
        type: "nginx",
        tls: { cert: true },
      },
      kinds: ["needs-review"],
    },
    {
      name: "enabled certificates",
      service: { type: "nginx", ssl: true },
      patch: { type: "nginx", tls: { cert: true } },
      kinds: ["needs-review"],
    },
    {
      name: "disabled certificates",
      service: { type: "nginx", ssl: false },
      patch: { type: "nginx", tls: { cert: false } },
      kinds: [],
    },
    {
      name: "environment list",
      service: { type: "node:22", environment: ["A=1", "B=x=y", "EMPTY="] },
      patch: { type: "node:22", environment: { A: "1", B: "x=y", EMPTY: "" } },
      kinds: [],
    },
    {
      name: "environment mapping",
      service: { type: "node:22", environment: { A: 1, B: false, EMPTY: "", OMIT: null } },
      patch: { type: "node:22", environment: { A: "1", B: "false", EMPTY: "" } },
      kinds: ["dropped"],
    },
    ...["cached", "delegated", "consistent"].map((app_mount) => ({
      name: `${app_mount} mount consistency`,
      service: { type: "node:22", app_mount },
      patch: { type: "node:22" },
      kinds: ["dropped"],
    })),
    ...[false, "disabled", "off"].map((app_mount) => ({
      name: `${app_mount} app mount`,
      service: { type: "node:22", app_mount },
      patch: { type: "node:22", appMount: false },
      kinds: ["rewritten"],
    })),
    {
      name: "direct common fields",
      service: { type: "node:22", command: ["npm", "start"], port: "3001", user: "node" },
      patch: { type: "node:22", command: "npm && start", port: 3001, user: "node" },
      kinds: [],
    },
    {
      name: "app-relative webroot with a leading current directory",
      service: { type: "php:8.3", webroot: "./web/" },
      patch: { type: "php:8.3", webroot: "./web/" },
      kinds: [],
    },
    {
      name: "app-root webroot",
      service: { type: "php:8.3", webroot: "." },
      patch: { type: "php:8.3", webroot: "." },
      kinds: [],
    },
    {
      name: "container-absolute webroot",
      service: { type: "php:8.3", webroot: "/app/web" },
      patch: { type: "php:8.3", webroot: "/app/web" },
      kinds: [],
    },
    {
      name: "unowned options",
      service: {
        type: "php:8.3",
        overrides: { image: "custom" },
        build: ["true"],
        run: ["true"],
        via: "nginx",
        composer: "2",
        xdebug: true,
        db_client: "mysql",
        authentication: true,
        core: "main",
        mailFrom: [],
        password: "secret",
        persist: true,
        globals: {},
        hosts: [],
        backend: "app",
        backendPort: 80,
        maxMessages: 50,
        cores: [],
      },
      patch: { type: "php:8.3" },
      kinds: [],
    },
  ];

  test.each([...cases])("lowers $name when authored", ({ service, patch, kinds }) => {
    // Given the hand-authored service and service-relative context above.
    // When common catalog fields are lowered.
    const result = lowerCatalogCommon(service, ctx);
    // Then only the expected wire fields and diagnostics are emitted.
    expect(result.patch).toEqual(patch);
    expect(result.blocked).toBeUndefined();
    const actualKinds: readonly string[] = result.diagnostics.map((diagnostic) => diagnostic.kind);
    expect(actualKinds).toEqual(kinds);
    for (const diagnostic of result.diagnostics) {
      expect(diagnostic.remediation?.trim().length).toBeGreaterThan(0);
      expect(diagnostic.keyPath.slice(0, 2)).toEqual([...ctx.keyPath]);
    }
  });

  test("names the nginx service for the server files of nginx-fronted PHP", () => {
    // Given PHP served by nginx with server and vhost files.
    const service = {
      type: "php:8.3",
      via: "nginx",
      config: { php: "config/php.ini", server: "config/nginx.conf", vhosts: "config/default.conf" },
    };
    // When common catalog fields are lowered.
    const result = lowerCatalogCommon(service, ctx);
    // Then nothing mounts them, and each note says how to use the file.
    expect(result.patch).toEqual({ type: "php:8.3", configFiles: { php: "config/php.ini" } });
    expect(result.companions).toBeUndefined();
    const notes = result.diagnostics.filter(({ kind }) => kind === "needs-review");
    expect(notes.map(({ remediation }) => remediation)).toEqual([
      expect.stringContaining("on app-nginx at /etc/nginx/conf.d/extra.conf"),
      expect.stringMatching(/on app-nginx at \/etc\/nginx\/conf\.d\/default\.conf.*app:9000 for fpm:9000/u),
    ]);
  });

  test.each([
    { type: "apache", key: "vhosts" },
    { type: "apache", key: "server" },
  ])("does not guess where another image reads $key", ({ type, key }) => {
    const result = lowerCatalogCommon({ type, config: { [key]: "a.conf" } }, { ...ctx, hasOwnImage: true });
    expect(result.patch).toEqual({ type });
    expect(result.diagnostics.map(({ kind }) => kind)).toEqual(["needs-review"]);
  });

  test.each([
    { name: "a home file", php: "~/php.ini" },
    { name: "a file above the app", php: "./../php.ini" },
  ])("keeps php.ini a mount for $name, which configFiles.php refuses", ({ php }) => {
    const result = lowerCatalogCommon({ type: "php:8.3", config: { php } }, ctx);
    expect(result.patch.configFiles).toBeUndefined();
    expect(result.patch.mounts).toEqual([
      {
        type: "bind",
        source: php,
        target: "/usr/local/etc/php/conf.d/zzz-lando-my-custom.ini",
        readOnly: true,
      },
    ]);
  });

  test("renames mongo when the legacy alias is used", () => {
    // Given a supported legacy MongoDB alias.
    const service = { type: "mongo:7" };
    // When lowered.
    const result = lowerCatalogCommon(service, ctx);
    // Then the rename is explicit and reported exactly once.
    expect(result.patch).toEqual({ type: "mongodb:7" });
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ kind: "rewritten", keyPath: [...ctx.keyPath, "type"] });
    expect(result.diagnostics[0]?.message).toContain("mongo");
    expect(result.diagnostics[0]?.message).toContain("mongodb");
  });

  test.each(["memcached:1.6", "php:7.4"])("blocks %s when its version is unavailable", (type) => {
    // Given an unsupported version.
    const service = { type };
    // When lowered.
    const result = lowerCatalogCommon(service, ctx);
    // Then no replacement type or image is manufactured.
    expect(result.blocked).toBe(true);
    expect(result.patch).toEqual({});
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.kind).toBe("unsupported");
    expect(result.diagnostics[0]?.message).toContain(type.split(":")[1]);
    if (type === "php:7.4") expect(result.diagnostics[0]?.remediation).toContain("8.3");
  });

  test("exposes unknown resolution when the orchestrator must decide image fallback", () => {
    // Given an unknown type carrying an override owned by the caller.
    const service = { type: "frobnicator", overrides: { image: "custom:1" } };
    // When lowered.
    const result = lowerCatalogCommon(service, ctx);
    // Then the caller can distinguish this block and filter the diagnostic.
    expect(result.resolution).toEqual({ _tag: "unknown-type", id: "frobnicator" });
    expect(result.blocked).toBe(true);
    expect(result.patch).toEqual({});
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ kind: "unsupported", keyPath: [...ctx.keyPath, "type"] });
  });

  test("names the destination when PostgreSQL configuration is mapped", () => {
    // Given one mapped slot and an unknown slot.
    const service = {
      type: "postgres:16",
      config: { database: "config/postgresql.conf", unknown: "other.conf" },
    };
    // When lowered.
    const result = lowerCatalogCommon(service, ctx);
    // Then only the mapped slot survives, with an actionable destination.
    expect(result.patch).toEqual({ type: "postgres:16", configFiles: { server: "config/postgresql.conf" } });
    expect(result.diagnostics).toHaveLength(2);
    expect(result.diagnostics.find((diagnostic) => diagnostic.kind === "rewritten")?.message).toContain(
      "/etc/lando/postgresql.conf",
    );
    expect(result.diagnostics.find((diagnostic) => diagnostic.kind === "dropped")?.keyPath).toEqual([
      ...ctx.keyPath,
      "config",
      "unknown",
    ]);
  });

  test("names the destination the MySQL service mounts its server configuration at", () => {
    // Given a mapped MySQL database slot.
    const service = { type: "mysql:8.0", config: { database: "config/my.cnf" } };
    // When lowered.
    const result = lowerCatalogCommon(service, ctx);
    // Then the diagnostic names the path the native service actually mounts.
    expect(result.patch).toEqual({ type: "mysql:8.0", configFiles: { server: "config/my.cnf" } });
    expect(result.diagnostics.find((diagnostic) => diagnostic.kind === "rewritten")?.message).toContain(
      "/etc/mysql/my.cnf",
    );
  });

  test.each(["redis:7", "elasticsearch:8"])(
    "drops %s server configuration because the native service has no config file slot",
    (type) => {
      // Given a Lando 3 server config file for a service Lando 4 never reads one for.
      const service = { type, config: { server: "config/server.conf" } };
      // When lowered.
      const result = lowerCatalogCommon(service, ctx);
      // Then the file is reported as dropped instead of carried into an ignored field.
      expect(result.patch).toEqual({ type });
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]).toMatchObject({
        kind: "dropped",
        keyPath: [...ctx.keyPath, "config", "server"],
      });
    },
  );

  test.each(["mem", "plugins"])("drops %s when it is not an option of the service", (key) => {
    // Given an explicitly authored key unsupported by this service type.
    const service = { type: "node:22", [key]: false };
    // When lowered.
    const result = lowerCatalogCommon(service, ctx);
    // Then the key is dropped with removal remediation, without blocking.
    expect(result.patch).toEqual({ type: "node:22" });
    expect(result.blocked).toBeUndefined();
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ kind: "dropped", keyPath: [...ctx.keyPath, key] });
    expect(result.diagnostics[0]?.message).toBe(`${key} is not an option of node in Lando 3 or Lando 4.`);
    expect(result.diagnostics[0]?.remediation).toBe(`Remove ${key}.`);
  });

  test("drops moreHttpPorts with manual endpoint remediation", () => {
    // Given / When
    const result = lowerCatalogCommon({ type: "node:22", moreHttpPorts: ["8888"] }, ctx);
    // Then
    expect(result.patch).toEqual({ type: "node:22" });
    expect(result.blocked).toBeUndefined();
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({
      kind: "dropped",
      keyPath: [...ctx.keyPath, "moreHttpPorts"],
    });
    expect(result.diagnostics[0]?.remediation).toContain("endpoint");
    expect(result.diagnostics[0]?.remediation).not.toMatch(/US-\d/u);
  });

  test("rewrites meUser as the service user", () => {
    // Given / When
    const result = lowerCatalogCommon({ type: "node:22", meUser: "node" }, ctx);
    // Then
    expect(result.patch).toEqual({ type: "node:22", user: "node" });
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        kind: "rewritten",
        keyPath: [...ctx.keyPath, "meUser"],
        message: "Rewrote meUser as the service user.",
      }),
    ]);
  });
});
