import { describe, expect, test } from "bun:test";
import {
  CommandConfirmationError,
  SqlCommandFailedError,
  SqlDumpCompressionError,
  SqlDumpNotFoundError,
  SqlSeedSourceError,
  SqlServiceAmbiguousError,
  SqlServiceNotFoundError,
} from "@lando/sdk/errors";
import { Schema } from "effect";

describe("SqlServiceNotFoundError", () => {
  test("encodes and decodes with _tag intact when a requested service is missing", () => {
    const error = new SqlServiceNotFoundError({
      message: "No SQL service named cache.",
      service: "cache",
      available: ["database", "postgres"],
      remediation: "Pass --service database.",
    });

    expect(error._tag).toBe("SqlServiceNotFoundError");
    expect(Schema.is(SqlServiceNotFoundError)(error)).toBe(true);

    const encoded = Schema.encodeUnknownSync(SqlServiceNotFoundError)(error);
    const decoded = Schema.decodeUnknownSync(SqlServiceNotFoundError)(encoded);

    expect(decoded._tag).toBe("SqlServiceNotFoundError");
    expect(decoded.service).toBe("cache");
    expect(decoded.available).toEqual(["database", "postgres"]);
    expect(decoded.remediation).toBe("Pass --service database.");
  });

  test("omits optional service when no requested name was given", () => {
    const error = new SqlServiceNotFoundError({
      message: "No SQL service is available.",
      available: [],
      remediation: "Add a database service to the Landofile.",
    });

    expect(error._tag).toBe("SqlServiceNotFoundError");
    expect(error.service).toBeUndefined();
    expect(Schema.is(SqlServiceNotFoundError)(error)).toBe(true);
  });
});

describe("SqlServiceAmbiguousError", () => {
  test("encodes and decodes with _tag intact when multiple SQL services exist", () => {
    const error = new SqlServiceAmbiguousError({
      message: "Multiple SQL services are available.",
      available: ["database", "postgres"],
      remediation: "Pass --service to select one.",
    });

    expect(error._tag).toBe("SqlServiceAmbiguousError");
    expect(Schema.is(SqlServiceAmbiguousError)(error)).toBe(true);

    const encoded = Schema.encodeUnknownSync(SqlServiceAmbiguousError)(error);
    const decoded = Schema.decodeUnknownSync(SqlServiceAmbiguousError)(encoded);

    expect(decoded._tag).toBe("SqlServiceAmbiguousError");
    expect(decoded.available).toEqual(["database", "postgres"]);
    expect(decoded.remediation).toBe("Pass --service to select one.");
  });
});

describe("CommandConfirmationError", () => {
  test.each(["declined", "non-interactive"] as const)(
    "encodes and decodes with _tag and reason %s intact",
    (reason) => {
      const error = new CommandConfirmationError({
        reason,
        commandId: "db:reset",
        flag: "yes",
        message: "Command cancelled; nothing was changed.",
        remediation: "Re-run with --yes.",
        steps: ["reset database"],
      });

      expect(error._tag).toBe("CommandConfirmationError");
      expect(Schema.is(CommandConfirmationError)(error)).toBe(true);

      const encoded = Schema.encodeUnknownSync(CommandConfirmationError)(error);
      const decoded = Schema.decodeUnknownSync(CommandConfirmationError)(encoded);

      expect(decoded._tag).toBe("CommandConfirmationError");
      expect(decoded.reason).toBe(reason);
      expect(decoded).toMatchObject({ commandId: "db:reset", flag: "yes", steps: ["reset database"] });
      expect(decoded.remediation).toBe("Re-run with --yes.");
    },
  );
});

describe("SqlCommandFailedError", () => {
  test("encodes and decodes with _tag intact when an in-service command fails", () => {
    const error = new SqlCommandFailedError({
      message: "Database command failed in database.",
      service: "database",
      command: ["mysql", "-e", "DROP DATABASE app"],
      exitCode: 7,
      stderrTail: "Access denied",
      recoverySnapshotId: "recovery-1",
      remediation: "Inspect the service logs, then retry the import, export, or reset.",
    });

    expect(error._tag).toBe("SqlCommandFailedError");
    expect(Schema.is(SqlCommandFailedError)(error)).toBe(true);

    const encoded = Schema.encodeUnknownSync(SqlCommandFailedError)(error);
    const decoded = Schema.decodeUnknownSync(SqlCommandFailedError)(encoded);

    expect(decoded._tag).toBe("SqlCommandFailedError");
    expect(decoded.service).toBe("database");
    expect(decoded.command).toEqual(["mysql", "-e", "DROP DATABASE app"]);
    expect(decoded.exitCode).toBe(7);
    expect(decoded.stderrTail).toBe("Access denied");
    expect(decoded.recoverySnapshotId).toBe("recovery-1");
  });
});

describe("SqlDumpNotFoundError", () => {
  test("encodes and decodes with _tag intact when an import dump is missing", () => {
    const error = new SqlDumpNotFoundError({
      message: "Dump file not found: /tmp/sql-app/_backups/missing.sql.gz",
      path: "/tmp/sql-app/_backups/missing.sql.gz",
      appRoot: "/tmp/sql-app",
      remediation: "Check the path. Relative dumps resolve from the app root (/tmp/sql-app).",
    });

    expect(error._tag).toBe("SqlDumpNotFoundError");
    expect(Schema.is(SqlDumpNotFoundError)(error)).toBe(true);

    const encoded = Schema.encodeUnknownSync(SqlDumpNotFoundError)(error);
    const decoded = Schema.decodeUnknownSync(SqlDumpNotFoundError)(encoded);

    expect(decoded._tag).toBe("SqlDumpNotFoundError");
    expect(decoded.path).toBe("/tmp/sql-app/_backups/missing.sql.gz");
    expect(decoded.appRoot).toBe("/tmp/sql-app");
    expect(decoded.remediation).toContain("app root");
  });
});

describe("SqlDumpCompressionError", () => {
  test("encodes and decodes with _tag intact when host dump compression fails", () => {
    const error = new SqlDumpCompressionError({
      message: "Failed to decompress dump file: /tmp/sql-app/dump.sql.zst",
      path: "/tmp/sql-app/dump.sql.zst",
      compression: "zstd",
      operation: "decompress",
      remediation: "Confirm the dump is valid gzip or zstd, then retry the import.",
    });

    expect(error._tag).toBe("SqlDumpCompressionError");
    expect(Schema.is(SqlDumpCompressionError)(error)).toBe(true);

    const encoded = Schema.encodeUnknownSync(SqlDumpCompressionError)(error);
    const decoded = Schema.decodeUnknownSync(SqlDumpCompressionError)(encoded);

    expect(decoded._tag).toBe("SqlDumpCompressionError");
    expect(decoded.path).toBe("/tmp/sql-app/dump.sql.zst");
    expect(decoded.compression).toBe("zstd");
    expect(decoded.operation).toBe("decompress");
  });
});

describe("SqlSeedSourceError", () => {
  test("round-trips every source and family field when app-to-app seeding is rejected", () => {
    const error = new SqlSeedSourceError({
      message: "mysql cannot seed postgres.",
      service: "database",
      sourceApp: "shop",
      sourceRoot: "/work/shop",
      sourceService: "db",
      sourceFamily: "mysql",
      targetFamily: "postgres",
      remediation: "Use a source database of the same family.",
    });

    const encoded = Schema.encodeUnknownSync(SqlSeedSourceError)(error);
    const decoded = Schema.decodeUnknownSync(SqlSeedSourceError)(encoded);

    expect(decoded).toBeInstanceOf(SqlSeedSourceError);
    expect(Schema.encodeUnknownSync(SqlSeedSourceError)(decoded)).toEqual(encoded);
    expect(decoded).toMatchObject({
      _tag: "SqlSeedSourceError",
      service: "database",
      sourceApp: "shop",
      sourceRoot: "/work/shop",
      sourceService: "db",
      sourceFamily: "mysql",
      targetFamily: "postgres",
    });
  });
});
