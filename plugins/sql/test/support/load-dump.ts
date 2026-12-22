import type { MysqlFamily } from "@lando/sdk/database-creds";
import { makeMysqlDumpAdjuster } from "../../src/dump-adjustments.ts";
import { parseMysqlServer } from "../../src/mysql-collations.ts";
import { MYSQL_8_4 } from "./mysql-servers.ts";

/** Runs a dump through the adjuster, for the server that gave `answer`, in chunks of one size. */
export const load = (
  dump: string | Uint8Array,
  answer: string | undefined,
  chunks: "one" | "bytes" | number = "one",
  client: MysqlFamily = answer === MYSQL_8_4 ? "mysql" : "mariadb",
  database = "app",
) => {
  const server = answer === undefined ? undefined : parseMysqlServer(answer);
  if (answer !== undefined && server === undefined) throw new Error("fixture answer did not parse");
  const adjuster = makeMysqlDumpAdjuster(
    client,
    server === undefined ? undefined : { service: "db", database, server },
  );
  const bytes = typeof dump === "string" ? Buffer.from(dump) : dump;
  const size = chunks === "one" ? Math.max(bytes.length, 1) : chunks === "bytes" ? 1 : chunks;
  const input = Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) =>
    bytes.subarray(index * size, (index + 1) * size),
  );
  const output = Buffer.concat([...input.flatMap((chunk) => adjuster.push(chunk)), ...adjuster.end()]);
  return {
    bytes: output,
    text: output.toString(),
    adjustments: adjuster.adjustments(),
    stopped: adjuster.stopped(),
  };
};
