import { describe, expect, test } from "bun:test";
import { isErrorSeverityLine } from "../src/log-severity.ts";

const mongoLines = async (): Promise<string[]> =>
  (await Bun.file(new URL("./fixtures/log-tail/mongo-fcv-failure.log", import.meta.url)).text())
    .trimEnd()
    .split("\n");

describe("isErrorSeverityLine", () => {
  test("marks only the fatal line of a MongoDB refusal log", async () => {
    const lines = await mongoLines();

    const errors = lines.flatMap((line, index) => (isErrorSeverityLine(line) ? [index] : []));

    expect(lines).toHaveLength(149);
    expect(errors).toEqual([78]);
  });

  test.each([
    ["PostgreSQL", "2026-11-30 21:25:22.617 UTC [1] FATAL:  database files are incompatible with server"],
    ["PostgreSQL ERROR", '2026-11-30 21:25:22.617 UTC [57] ERROR:  relation "users" does not exist'],
    ["MariaDB", "2026-11-30 21:25:22 0 [ERROR] InnoDB: Unsupported redo log format."],
    ["nginx", "2026/11/30 21:25:22 [emerg] 1#1: bind() to 0.0.0.0:80 failed (98: Address in use)"],
    ["nginx crit", "2026/11/30 21:25:22 [crit] 7#7: *1 connect() to unix:/run/php.sock failed"],
    ["Apache", "[Mon Nov 30 21:25:22.617 2026] [core:error] [pid 1] AH00111: Config variable not defined"],
    ["pino", '{"level":50,"time":1796075122617,"msg":"boom"}'],
    ["pino fatal", '{"level":60,"time":1796075122617,"msg":"boom"}'],
    ["JSON severity", '{"severity":"CRITICAL","message":"disk full"}'],
    [
      "Elasticsearch 8",
      '{"@timestamp":"2026-11-30T21:25:22.617Z","log.level":"ERROR","message":"fatal exception"}',
    ],
    ["logfmt", 'time=2026-11-30T21:25:22Z level=error msg="listener failed"'],
    ["Tomcat", "30-Nov-2026 21:25:22.617 SEVERE [main] org.apache.catalina.startup.Catalina.start failed"],
    ["php-fpm alert", "[30-Nov-2026 21:25:22] ALERT: [pool www] user has not been defined"],
    ["php-fpm emergency", "[30-Nov-2026 21:25:22] EMERGENCY: failed to open configuration file"],
    ["PHP", "PHP Fatal error:  Uncaught Error: Call to undefined function foo() in /app/index.php:3"],
    ["Java logger", "2026-11-30 21:25:22.617 ERROR 1 --- [main] o.s.boot.SpringApplication : failed"],
    ["Python", "CRITICAL:root:cannot bind"],
    ["Go panic", "PANIC: runtime error: invalid memory address"],
    ["bracketed fatal", "[fatal] cannot continue"],
  ])("%s is an error", (_name, line) => {
    expect(isErrorSeverityLine(line)).toBe(true);
  });

  test.each([
    ["JSON info mentioning ERROR", '{"level":"info","msg":"saw ERROR in the upstream reply"}'],
    ["MongoDB info", '{"t":{},"s":"I","c":"WTRECOV","attr":{"verbose_level":"INFO","msg":"ERROR"}}'],
    ["MongoDB warning", '{"t":{},"s":"W","c":"CONTROL","msg":"Access control is not enabled"}'],
    ["pino info", '{"level":30,"msg":"FATAL is only a word here"}'],
    ["verbose_level key", 'verbose_level":"INFO" note'],
    ["lower-case prose", "json_output=(error,message) configured"],
    ["warning", "WARN disk usage at 80%"],
    ["logfmt info", 'level=info msg="ERROR in a quoted message"'],
    ["identifier", "NO_ERROR reported; ERRORS=0"],
    ["unbracketed lower-case", "an error was retried"],
    ["marker beyond the head", `${"x".repeat(512)} FATAL`],
  ])("%s is not an error", (_name, line) => {
    expect(isErrorSeverityLine(line)).toBe(false);
  });

  const nestedOrders = (top: string, nested: string, rest: string): ReadonlyArray<string> => [
    `{"context":{${nested}},${top},${rest}}`,
    `{${top},"context":{${nested}},${rest}}`,
  ];

  test.each([
    ...nestedOrders('"level":50', '"level":"info"', '"msg":"migration refused"'),
    ...nestedOrders('"s":"F"', '"s":"I"', '"msg":"Wrong mongod version"'),
    ...nestedOrders('"severity":"error"', '"severity":"debug","tags":["a",{"level":"info"}]', '"msg":"x"'),
  ])("a top-level error field decides even beside a nested info field: %s", (line) => {
    expect(isErrorSeverityLine(line)).toBe(true);
  });

  test.each([
    ...nestedOrders('"level":30', '"level":"error"', '"msg":"retrying"'),
    ...nestedOrders('"s":"I"', '"s":"F"', '"msg":"Shutting down"'),
    '{"msg":"saw \\"level\\":\\"error\\" upstream","level":"info"}',
  ])("a nested or quoted error field never speaks for the record: %s", (line) => {
    expect(isErrorSeverityLine(line)).toBe(false);
  });

  test("reads a top-level field from a record longer than the scanned head", () => {
    expect(isErrorSeverityLine(`{"level":50,"msg":"${"x".repeat(2000)}"}`)).toBe(true);
    expect(
      isErrorSeverityLine(`{"context":{"level":"error","detail":"${"x".repeat(2000)}"},"level":30}`),
    ).toBe(false);
  });
});
