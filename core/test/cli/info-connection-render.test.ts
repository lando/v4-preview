import { expect, test } from "bun:test";
import { stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { PortNumber, type ServiceConnection } from "@lando/sdk/schema";
import { Effect, Layer } from "effect";
import { infoSpec } from "../../src/cli/command-specs/app-lifecycle.ts";
import { renderInfoAppResult } from "../../src/cli/commands/info-render.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";
import { decorated, result, service } from "./info-storage-fixtures.ts";

const endpoint = { port: 5432, transport: "tcp", names: [], primary: true } as const;
const parameters = { binding: "assigned", protocol: "tcp", endpoint, database: "..", user: "lando" } as const;
const database: readonly ServiceConnection[] = [
  {
    ...parameters,
    scope: "app",
    source: "listener",
    host: "database",
    port: PortNumber.make(5432),
    state: "active",
  },
  {
    ...parameters,
    scope: "host",
    source: "publication",
    host: "localhost",
    port: PortNumber.make(49152),
    state: "inactive",
  },
];
const info = result(service("database", undefined, { type: "postgres:18", connections: database }));
const guidance = "no URI names this database; pass host, port, database, and user separately";

test("tells a reader to connect with separate parameters when no URI names the database", () => {
  // Given connections whose database no client URI can name.
  // When rendering plain and decorated info.
  const plain = renderInfoAppResult(info);
  const decoratedText = stripAnsi(renderInfoAppResult(info, decorated(400)));
  // Then both surfaces show every component and the guidance, each scope once.
  const host = `localhost:49152 database=".." user="lando" [${guidance}; inactive]`;
  const app = `database:5432 database=".." user="lando" [${guidance}]`;
  expect(plain).toContain(`database\trunning\t${host}\t${app}`);
  expect(decoratedText).toContain(guidance);
  expect(decoratedText).toContain('database=".." user="lando"');
});

test("reports the components, and no URI, in machine info", async () => {
  // Given the same info result.
  const io = createBufferedRendererIO();
  // When the command boundary writes JSON.
  await runWithRendererHandling(Effect.succeed(info), {
    runtime: Layer.empty,
    rendererMode: "plain",
    resultFormat: "json",
    command: infoSpec.id,
    resultSchema: infoSpec.resultSchema,
    io,
    render: (value, ctx) => infoSpec.render?.(value, undefined, ctx),
    formatError: ({ error }) => String(error),
  });
  // Then each connection carries host, port, database, and user, with no URL field.
  const envelope: { readonly result: { readonly services: readonly { readonly connections: unknown }[] } } =
    JSON.parse(io.stdout());
  expect(envelope.result.services[0]?.connections).toEqual(JSON.parse(JSON.stringify(database)));
  expect(io.stdout()).not.toContain('"url"');
});
