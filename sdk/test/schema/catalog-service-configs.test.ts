import { describe, expect, test } from "bun:test";
import { ServiceConfig, ServiceCreds, ServiceCredsConfig } from "@lando/sdk/schema";
import * as catalog from "@lando/sdk/schema/services";
import { AdminerServiceConfig } from "@lando/sdk/schema/services/adminer";
import { DesktopServiceConfig } from "@lando/sdk/schema/services/desktop";
import { DotnetServiceConfig } from "@lando/sdk/schema/services/dotnet";
import { LocalStackServiceConfig } from "@lando/sdk/schema/services/localstack";
import { MAILHOG_DEPRECATION_NOTICE, MailhogServiceConfig } from "@lando/sdk/schema/services/mailhog";
import { MailpitServiceConfig } from "@lando/sdk/schema/services/mailpit";
import { MinIOServiceConfig } from "@lando/sdk/schema/services/minio";
import { MssqlServiceConfig } from "@lando/sdk/schema/services/mssql";
import { MysqlServiceConfig } from "@lando/sdk/schema/services/mysql";
import { PhpServiceConfig } from "@lando/sdk/schema/services/php";
import { PhpMyAdminServiceConfig } from "@lando/sdk/schema/services/phpmyadmin";
import { RabbitMQServiceConfig } from "@lando/sdk/schema/services/rabbitmq";
import { TomcatServiceConfig } from "@lando/sdk/schema/services/tomcat";
import { VarnishServiceConfig } from "@lando/sdk/schema/services/varnish";
import { XhguiServiceConfig } from "@lando/sdk/schema/services/xhgui";
import { Schema } from "effect";

const strictDecode = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: unknown) =>
  Schema.decodeUnknownResult(schema, { onExcessProperty: "error" })(input);

describe("catalog service config schemas", () => {
  test.each(
    Object.entries(catalog).flatMap(([name, value]) =>
      name.endsWith("ServiceConfig") && Schema.isSchema(value) ? [[name, value] as const] : [],
    ),
  )("%s accepts tls and outboundProxy", (name, schema) => {
    const service = {
      ...(name === "VarnishServiceConfig" ? { backend: "app" } : {}),
      tls: { cert: true, ca: { certs: ["./corp.pem"], inherit: false } },
      outboundProxy: { inherit: true },
    };
    expect(strictDecode(schema as Schema.ConstraintDecoder<unknown>, service)).toMatchObject({
      _tag: "Success",
      success: service,
    });
  });

  test.each(["rabbitmq", "rabbitmq:3", "rabbitmq:4"] as const)(
    "Given RabbitMQ type %s, when decoding shared service fields, then it succeeds",
    (type) => {
      // Given
      const input = {
        type,
        image: "rabbitmq:4-management",
        port: 5672,
        environment: { RABBITMQ_DEFAULT_USER: "lando" },
      };

      // When
      const result = strictDecode(RabbitMQServiceConfig, input);

      // Then
      expect(result._tag).toBe("Success");
    },
  );

  test.each(["tomcat", "tomcat:9", "tomcat:10", "tomcat:11"] as const)(
    "Given Tomcat type %s, when decoding shared service fields, then it succeeds",
    (type) => {
      // Given
      const input = {
        type,
        image: "tomcat:11-jre21",
        port: 8080,
        webroot: "/usr/local/tomcat/webapps/ROOT",
        tls: { cert: true },
      };

      // When
      const result = strictDecode(TomcatServiceConfig, input);

      // Then
      expect(result._tag).toBe("Success");
    },
  );

  test.each(["varnish", "varnish:6", "varnish:7"] as const)(
    "Given Varnish type %s with a backend, when decoding, then it succeeds",
    (type) => {
      // Given
      const input = {
        type,
        image: "varnish:7",
        port: 80,
        backend: "appserver",
      };

      // When
      const result = strictDecode(VarnishServiceConfig, input);

      // Then
      expect(result._tag).toBe("Success");
    },
  );

  test("Given Varnish without a backend, when decoding, then it fails", () => {
    // Given / When
    const result = strictDecode(VarnishServiceConfig, { type: "varnish", image: "varnish:7" });

    // Then
    expect(result._tag).toBe("Failure");
  });

  test.each(["dotnet", "dotnet:8.0", "dotnet:9.0", "dotnet:10.0", "dotnet:11.0"] as const)(
    "Given .NET type %s, when decoding shared service fields, then it succeeds",
    (type) => {
      // Given
      const input = {
        type,
        image: "mcr.microsoft.com/dotnet/sdk:9.0",
        port: 5000,
        tls: { cert: true },
      };

      // When
      const result = strictDecode(DotnetServiceConfig, input);

      // Then
      expect(result._tag).toBe("Success");
    },
  );

  test.each(["mssql", "mssql:2019", "mssql:2022"] as const)(
    "Given SQL Server type %s with creds, when decoding, then it succeeds",
    (type) => {
      // Given
      const input = {
        type,
        image: "mcr.microsoft.com/mssql/server:2022-latest",
        port: 1433,
        creds: { user: "sa", password: "secret", database: "lando" },
      };

      // When
      const result = strictDecode(MssqlServiceConfig, input);

      // Then
      expect(result._tag).toBe("Success");
    },
  );

  test.each(["mysql", "mysql:8.0", "mysql:8.4", "mysql:9.7"] as const)(
    "Given MySQL type %s with creds, when decoding, then it succeeds",
    (type) => {
      // Given
      const input = {
        type,
        port: 3306,
        creds: { user: "lando", password: "secret", database: "lando" },
      };

      // When
      const result = strictDecode(MysqlServiceConfig, input);

      // Then
      expect(result._tag).toBe("Success");
    },
  );

  test.each(["phpmyadmin", "phpmyadmin:5", "phpmyadmin:latest"] as const)(
    "Given phpMyAdmin type %s with hosts, when decoding, then it succeeds",
    (type) => {
      // Given
      const input = {
        type,
        image: "phpmyadmin:5",
        port: 80,
        hosts: ["database"],
        tls: { cert: true },
      };

      // When
      const result = strictDecode(PhpMyAdminServiceConfig, input);

      // Then
      expect(result._tag).toBe("Success");
    },
  );

  test("Given XHGui shared service fields, when decoding, then it succeeds", () => {
    // Given
    const input = { type: "xhgui", image: "ghcr.io/perftools/xhgui:0.26", port: 8080 };

    // When
    const result = strictDecode(XhguiServiceConfig, input);

    // Then
    expect(result._tag).toBe("Success");
  });

  test("Given Desktop shared service fields, when decoding, then it succeeds", () => {
    // Given
    const input = {
      type: "desktop",
      image: "debian:13-slim",
      port: 6080,
    };

    // When
    const result = strictDecode(DesktopServiceConfig, input);

    // Then
    expect(result._tag).toBe("Success");
  });

  test.each(["adminer", "adminer:6"] as const)(
    "Given Adminer type %s, when decoding shared service fields, then it succeeds",
    (type) => {
      // Given
      const input = {
        type,
        image: "adminer:6",
        port: 8080,
      };

      // When
      const result = strictDecode(AdminerServiceConfig, input);

      // Then
      expect(result._tag).toBe("Success");
    },
  );

  test("Given phpMyAdmin hosts as a single string, when decoding, then it succeeds", () => {
    // Given / When
    const result = strictDecode(PhpMyAdminServiceConfig, {
      type: "phpmyadmin",
      image: "phpmyadmin:5",
      hosts: "database",
    });

    // Then
    expect(result._tag).toBe("Success");
  });

  test("Given phpMyAdmin with partial creds, when decoding, then it succeeds", () => {
    // Given
    const input = {
      type: "phpmyadmin",
      image: "phpmyadmin:5",
      port: 80,
      hosts: ["database"],
      creds: { user: "lando", password: "secret" },
    };

    // When
    const result = strictDecode(PhpMyAdminServiceConfig, input);

    // Then
    expect(result._tag).toBe("Success");
  });

  test.each([
    ["MinIOServiceConfig", MinIOServiceConfig, { type: "minio", image: "minio/minio", port: 9000 }],
    [
      "LocalStackServiceConfig",
      LocalStackServiceConfig,
      { type: "localstack", image: "localstack/localstack", port: 4566 },
    ],
    ["MailpitServiceConfig", MailpitServiceConfig, { type: "mailpit", image: "axllent/mailpit", port: 1025 }],
    ["MailhogServiceConfig", MailhogServiceConfig, { type: "mailhog", image: "mailhog/mailhog", port: 1025 }],
  ] as const)("Given %s shared service fields, when decoding, then it succeeds", (_name, schema, input) => {
    // Given / When
    const result = strictDecode(schema, input);

    // Then
    expect(result._tag).toBe("Success");
  });

  test.each([
    ["RabbitMQServiceConfig", RabbitMQServiceConfig, { type: "minio" }],
    ["MinIOServiceConfig", MinIOServiceConfig, { type: "rabbitmq" }],
    ["LocalStackServiceConfig", LocalStackServiceConfig, { type: "minio" }],
    ["MailpitServiceConfig", MailpitServiceConfig, { type: "mailhog" }],
    ["MailhogServiceConfig", MailhogServiceConfig, { type: "mailpit" }],
    ["TomcatServiceConfig", TomcatServiceConfig, { type: "varnish" }],
    ["VarnishServiceConfig", VarnishServiceConfig, { type: "tomcat", backend: "appserver" }],
    ["DotnetServiceConfig", DotnetServiceConfig, { type: "tomcat" }],
    ["MssqlServiceConfig", MssqlServiceConfig, { type: "mysql" }],
    ["MysqlServiceConfig", MysqlServiceConfig, { type: "mssql" }],
    ["PhpMyAdminServiceConfig", PhpMyAdminServiceConfig, { type: "php" }],
    ["AdminerServiceConfig", AdminerServiceConfig, { type: "phpmyadmin" }],
    ["DesktopServiceConfig", DesktopServiceConfig, { type: "adminer" }],
    ["XhguiServiceConfig", XhguiServiceConfig, { type: "adminer" }],
  ] as const)("Given %s with another catalog type, when decoding, then it fails", (_name, schema, input) => {
    // Given / When
    const result = strictDecode(schema, input);

    // Then
    expect(result._tag).toBe("Failure");
  });

  test("Given MinIO with a bucket, when decoding, then it succeeds", () => {
    // Given / When
    const result = strictDecode(MinIOServiceConfig, {
      type: "minio",
      image: "minio/minio",
      port: 9000,
      bucket: "uploads",
    });

    // Then
    expect(result._tag).toBe("Success");
  });

  test.each([
    ["MinIOServiceConfig", MinIOServiceConfig, { type: "minio", database: "uploads" }],
    ["RabbitMQServiceConfig", RabbitMQServiceConfig, { type: "rabbitmq", database: "app" }],
    ["LocalStackServiceConfig", LocalStackServiceConfig, { type: "localstack", database: "app" }],
    ["MailpitServiceConfig", MailpitServiceConfig, { type: "mailpit", database: "app" }],
    ["MailhogServiceConfig", MailhogServiceConfig, { type: "mailhog", database: "app" }],
  ] as const)(
    "Given %s with the removed database key, when strictly decoding, then it fails",
    (_name, schema, input) => {
      // Given / When
      const result = strictDecode(schema, input);

      // Then
      expect(result._tag).toBe("Failure");
    },
  );

  test.each([
    ["RabbitMQServiceConfig", RabbitMQServiceConfig, { type: "rabbitmq", buckets: ["data"] }],
    ["MinIOServiceConfig", MinIOServiceConfig, { type: "minio", consoleSocket: 9001 }],
    ["LocalStackServiceConfig", LocalStackServiceConfig, { type: "localstack", services: ["s3"] }],
    ["MailpitServiceConfig", MailpitServiceConfig, { type: "mailpit", smtpPort: 1025 }],
    ["MailhogServiceConfig", MailhogServiceConfig, { type: "mailhog", smtpPort: 1025 }],
    ["TomcatServiceConfig", TomcatServiceConfig, { type: "tomcat", servletPort: 8080 }],
    ["VarnishServiceConfig", VarnishServiceConfig, { type: "varnish", backend: "appserver", vclPort: 80 }],
    ["DotnetServiceConfig", DotnetServiceConfig, { type: "dotnet", runtimePort: 5000 }],
    ["MssqlServiceConfig", MssqlServiceConfig, { type: "mssql", saPassword: "secret" }],
    ["MysqlServiceConfig", MysqlServiceConfig, { type: "mysql", socket: "/tmp/mysql.sock" }],
    ["PhpMyAdminServiceConfig", PhpMyAdminServiceConfig, { type: "phpmyadmin", uploadLimit: "64M" }],
    ["AdminerServiceConfig", AdminerServiceConfig, { type: "adminer", uploadLimit: "64M" }],
  ] as const)(
    "Given %s with an unknown key, when strictly decoding, then it fails",
    (_name, schema, input) => {
      // Given / When
      const result = strictDecode(schema, input);

      // Then
      expect(result._tag).toBe("Failure");
    },
  );

  test("Given the MailHog notice, when inspected, then it names mailpit as the 5.0.0 replacement", () => {
    // Given / When / Then
    expect(MAILHOG_DEPRECATION_NOTICE.since).toBe("4.2.0");
    expect(MAILHOG_DEPRECATION_NOTICE.removeIn).toBe("5.0.0");
    expect(MAILHOG_DEPRECATION_NOTICE.replacement).toBe("mailpit");
    expect(MAILHOG_DEPRECATION_NOTICE.severity).toBe("warn");
  });
});

describe("ServiceCreds, ServiceCredsConfig, and ServiceConfig hosts", () => {
  test.each([
    {},
    { user: "lando" },
    { password: "secret" },
    { database: "app" },
    { rootPassword: "root-secret" },
  ])("Given authored ServiceCredsConfig %j, when decoding, then it succeeds", (input) => {
    // Given / When
    const result = strictDecode(ServiceCredsConfig, input);

    // Then
    expect(result._tag).toBe("Success");
  });

  test.each(["database", "password"])(
    "Given a flat ServiceConfig %s, when strictly decoding, then it fails",
    (key) => {
      // Given / When
      const result = strictDecode(ServiceConfig, { [key]: "app" });

      // Then
      expect(result._tag).toBe("Failure");
    },
  );

  test("Given complete ServiceCreds, when decoding, then it succeeds", () => {
    // Given
    const input = { user: "lando", password: "secret", database: "app", rootPassword: "root-secret" };

    // When
    const result = strictDecode(ServiceCreds, input);

    // Then
    expect(result._tag).toBe("Success");
  });

  test("Given ServiceCreds without rootPassword, when decoding, then it succeeds", () => {
    // Given / When
    const result = strictDecode(ServiceCreds, { user: "lando", password: "secret", database: "app" });

    // Then
    expect(result._tag).toBe("Success");
  });

  test("Given ServiceCreds missing a required field, when decoding, then it fails", () => {
    // Given / When
    const result = strictDecode(ServiceCreds, { user: "lando", password: "secret" });

    // Then
    expect(result._tag).toBe("Failure");
  });

  test("Given ServiceConfig creds and hosts, when strictly decoding, then it succeeds", () => {
    // Given
    const input = {
      type: "mssql",
      creds: { user: "sa", password: "secret", database: "lando" },
      hosts: ["database", "database2"],
    };

    // When
    const result = strictDecode(ServiceConfig, input);

    // Then
    expect(result._tag).toBe("Success");
  });

  test("Given ServiceConfig hosts as a string, when strictly decoding, then it succeeds", () => {
    // Given / When
    const result = strictDecode(ServiceConfig, { hosts: "database" });

    // Then
    expect(result._tag).toBe("Success");
  });

  test.each(["php:8.1", "php:8.2", "php:8.3", "php:8.4", "php:8.5", "php:8.6"] as const)(
    "Given PHP type %s, when decoding composer selection, then it succeeds",
    (type) => {
      // Given
      const input = {
        type,
        webroot: "/app",
        allowOverride: false,
        composer: "2.7.7",
      };

      // When
      const result = strictDecode(PhpServiceConfig, input);

      // Then
      expect(result._tag).toBe("Success");
    },
  );

  test("Given a syntactically valid unshipped PHP version, when decoding, then schema validation defers availability to the planner", () => {
    // Given / When
    const result = strictDecode(PhpServiceConfig, { type: "php:9.0" });

    // Then
    expect(result._tag).toBe("Success");
  });

  test.each(["php", "php:", "php:8.3:cli"] as const)(
    "Given malformed PHP type %s, when decoding, then it fails",
    (type) => {
      // Given / When
      const result = strictDecode(PhpServiceConfig, { type });

      // Then
      expect(result._tag).toBe("Failure");
    },
  );

  test("Given PHP composer false, when decoding, then it succeeds", () => {
    // Given / When
    const result = strictDecode(PhpServiceConfig, { type: "php:8.5", composer: false });

    // Then
    expect(result._tag).toBe("Success");
  });

  test("Given PHP framework wordpress, when decoding, then it succeeds", () => {
    // Given / When
    const result = strictDecode(PhpServiceConfig, { type: "php:8.3", framework: "wordpress" });

    // Then
    expect(result._tag).toBe("Success");
  });

  test("Given ServiceConfig composer, when strictly decoding, then it succeeds", () => {
    // Given / When
    const result = strictDecode(ServiceConfig, { type: "php:8.5", composer: "2" });

    // Then
    expect(result._tag).toBe("Success");
  });

  test("Given ServiceConfig with an unknown key, when strictly decoding, then it fails", () => {
    // Given / When
    const result = strictDecode(ServiceConfig, { notAServiceField: true });

    // Then
    expect(result._tag).toBe("Failure");
  });
});
