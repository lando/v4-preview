import { describe, expect, test } from "bun:test";

import type { ServiceCreds } from "@lando/sdk/schema";

import { familyEnvFor, landoDbEnvFor, resolveServiceCreds } from "../src/services/_creds-helpers.ts";

const LANDO_DEFAULTS = { user: "lando", password: "lando", rootPassword: "lando-root" } as const;
const DATA_NAME = "myapp";

describe("resolveServiceCreds", () => {
  test("rejects conflicting authored user and MYSQL_USER", () => {
    // Given
    const input = {
      family: "mysql" as const,
      authored: { user: "bob" },
      environment: { MYSQL_USER: "alice" },
      dataName: DATA_NAME,
      defaults: LANDO_DEFAULTS,
    };

    // When
    expect(() => resolveServiceCreds(input)).toThrow("creds.user conflicts with environment.MYSQL_USER");
  });

  test("omitted authored user uses MYSQL_USER and does not invent lando", () => {
    // Given
    const input = {
      family: "mysql" as const,
      environment: { MYSQL_USER: "alice" },
      dataName: DATA_NAME,
      defaults: LANDO_DEFAULTS,
    };

    // When
    const creds = resolveServiceCreds(input);

    // Then
    expect(creds.user).toBe("alice");
  });

  test("omitted creds and no env uses defaults", () => {
    // Given
    const input = {
      family: "mysql" as const,
      dataName: DATA_NAME,
      defaults: LANDO_DEFAULTS,
    };

    // When
    const creds = resolveServiceCreds(input);

    // Then
    expect(creds).toEqual({ ...LANDO_DEFAULTS, database: DATA_NAME });
  });

  test("rejects conflicting authored database and MYSQL_DATABASE", () => {
    // Given
    const input = {
      family: "mysql" as const,
      authored: { database: "authored-db" },
      environment: { MYSQL_DATABASE: "env-db" },
      dataName: DATA_NAME,
      defaults: LANDO_DEFAULTS,
    };

    // When
    expect(() => resolveServiceCreds(input)).toThrow(
      "creds.database conflicts with environment.MYSQL_DATABASE",
    );
  });

  test("MYSQL_DATABASE wins over the default database", () => {
    // Given
    const input = {
      family: "mysql" as const,
      environment: { MYSQL_DATABASE: "env-db" },
      dataName: DATA_NAME,
      defaults: LANDO_DEFAULTS,
    };

    // When
    const creds = resolveServiceCreds(input);

    // Then
    expect(creds.database).toBe("env-db");
  });

  test("default database is used when nothing else is set", () => {
    // Given
    const input = {
      family: "mysql" as const,
      dataName: DATA_NAME,
      defaults: LANDO_DEFAULTS,
    };

    // When
    const creds = resolveServiceCreds(input);

    // Then
    expect(creds.database).toBe("myapp");
  });

  test("postgres defaults can be a generated hash, not lando", () => {
    // Given
    const hashed = "lando-a1b2c3d4e5f67890";
    const input = {
      family: "postgres" as const,
      dataName: DATA_NAME,
      defaults: { user: "lando", password: hashed },
    };

    // When
    const creds = resolveServiceCreds(input);

    // Then
    expect(creds.password).toBe(hashed);
    expect(creds.password).not.toBe("lando");
  });
});

describe("familyEnvFor", () => {
  test("mariadb writes both MARIADB_* and MYSQL_*", () => {
    // Given
    const creds: ServiceCreds = {
      user: "alice",
      password: "secret",
      database: "appdb",
      rootPassword: "root-secret",
    };

    // When
    const env = familyEnvFor("mariadb", creds);

    // Then
    expect(env).toEqual({
      MARIADB_USER: "alice",
      MARIADB_PASSWORD: "secret",
      MARIADB_DATABASE: "appdb",
      MARIADB_ROOT_PASSWORD: "root-secret",
      MYSQL_USER: "alice",
      MYSQL_PASSWORD: "secret",
      MYSQL_DATABASE: "appdb",
      MYSQL_ROOT_PASSWORD: "root-secret",
    });
  });

  test("mssql projects its effective administrator password to init and client aliases", () => {
    // Given
    const creds: ServiceCreds = {
      user: "sa",
      password: "Sa!secret",
      database: "appdb",
      rootPassword: "Sa!secret",
    };

    // When
    const env = familyEnvFor("mssql", creds);

    // Then
    expect(env).toEqual({
      SA_PASSWORD: "Sa!secret",
      MSSQL_SA_PASSWORD: "Sa!secret",
      SQLCMDPASSWORD: "Sa!secret",
    });
  });
});

describe("landoDbEnvFor", () => {
  test.each(["mysql", "mariadb", "mssql"] as const)(
    "%s preserves root password bindings in every owned projection",
    (family) => {
      const rootPassword = { _tag: "SecretRef", reference: "ROOT_PASSWORD" } as const;
      const creds = resolveServiceCreds({
        family,
        authored: { rootPassword },
        dataName: DATA_NAME,
        defaults: LANDO_DEFAULTS,
      });
      const environment = familyEnvFor(family, creds);
      expect(creds.rootPassword).toEqual(rootPassword);
      expect(landoDbEnvFor(creds, 5544).LANDO_DB_ROOT_PASSWORD).toEqual(rootPassword);
      if (family === "mssql") {
        expect(creds.user).toBe("sa");
        expect(creds.password).toEqual(rootPassword);
        expect(environment.SA_PASSWORD).toEqual(rootPassword);
        expect(environment.SQLCMDPASSWORD).toEqual(rootPassword);
      } else expect(environment.MYSQL_ROOT_PASSWORD).toEqual(rootPassword);
    },
  );

  test("mssql rejects incompatible native administrator aliases", () => {
    expect(() =>
      resolveServiceCreds({
        family: "mssql",
        dataName: DATA_NAME,
        defaults: LANDO_DEFAULTS,
        environment: {
          SA_PASSWORD: { _tag: "SecretRef", reference: "FIRST" },
          MSSQL_SA_PASSWORD: { _tag: "SecretRef", reference: "SECOND" },
        },
      }),
    ).toThrow("environment.SA_PASSWORD conflicts with environment.MSSQL_SA_PASSWORD");
  });

  test("omits LANDO_DB_ROOT_PASSWORD when rootPassword is absent", () => {
    // Given
    const creds: ServiceCreds = {
      user: "alice",
      password: "secret",
      database: "appdb",
    };

    // When
    const env = landoDbEnvFor(creds, 15432);

    // Then
    expect(env).toEqual({
      LANDO_DB_USER: "alice",
      LANDO_DB_PASSWORD: "secret",
      LANDO_DB_NAME: "appdb",
      LANDO_DB_PORT: "15432",
    });
    expect(env).not.toHaveProperty("LANDO_DB_ROOT_PASSWORD");
  });
});
