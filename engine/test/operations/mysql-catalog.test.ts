import { expect, test } from "bun:test";
import { parseMysqlCatalog } from "../../src/operations/database-convergence/mysql-catalog.ts";

// The client printed the users and schemas result sets and the partial-revokes marker, then stopped.
const stoppedAtPartialRevokes = [
  "lando\tusers",
  "app\t%\tcaching_sha2_password",
  "lando\tschemas",
  "appdb",
  "lando\tpartial-revokes",
].join("\n");

test("reads partial_revokes as off only when the server lacks the variable", () => {
  expect(
    parseMysqlCatalog("appdb", {
      exitCode: 1,
      stdout: stoppedAtPartialRevokes,
      stderr: "ERROR 1193 (HY000) at line 6: Unknown system variable 'partial_revokes'\n",
    }),
  ).toEqual({
    kind: "read",
    catalog: {
      userRows: [{ user: "app", host: "%", plugin: "caching_sha2_password" }],
      schemaPresent: true,
      partialRevokes: false,
    },
  });
});

test.each([
  "ERROR 2013 (HY000) at line 6: Lost connection to MySQL server during query",
  "",
  "ERROR 1045 (28000): Access denied for user 'Unknown system variable 'partial_revokes''@'%'",
])("fails a partial_revokes read the server never answered: %j", (stderr) => {
  expect(parseMysqlCatalog("appdb", { exitCode: 1, stdout: stoppedAtPartialRevokes, stderr })).toEqual({
    kind: "failed",
    at: "partial-revokes",
  });
});
