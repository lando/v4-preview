import { describe, expect, test } from "bun:test";
import { ServiceTypeError } from "@lando/sdk/errors";
import { ServiceConfig } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { composeServicePlan } from "./compose-harness.ts";

export const nativeListenPortSuite = (input: {
  readonly serviceType: ServiceType;
  readonly variable: string;
  readonly defaultPort: number;
  /** Launcher that runs the daemon beside an authored option file, without its flags. */
  readonly optionFileLauncher?: readonly string[];
  readonly startupCommand?: string;
  /** Command a catalog image gets with no authored port, server file, or extraArgs. */
  readonly idleCommand?: readonly string[];
  readonly reservedPorts?: readonly number[];
}) => {
  const type = input.serviceType.id;
  const port = input.defaultPort + 1000;
  const plan = (definition: Record<string, unknown>) =>
    composeServicePlan({
      serviceType: input.serviceType,
      service: Schema.decodeUnknownSync(ServiceConfig)({ type, ...definition }),
      serviceName: "db",
      appName: "port-test",
      appRoot: "/srv/apps/port-test",
      metadata: { resolvedAt: "2026-10-19T00:00:00Z", source: "listen-port", runtime: 4 },
    });
  describe(`${type} native listen port`, () => {
    test("keeps the published listener when no port is authored", async () => {
      const result = await plan({});
      expect(result.environment[input.variable]).toBe(String(input.defaultPort));
      if (input.idleCommand !== undefined) expect(result.command).toEqual([...input.idleCommand]);
      else if (input.startupCommand === undefined) expect(result.command).toBeUndefined();
      else expect(result.command?.[0]).toBe(input.startupCommand);
    });
    test.each([{ port }, { port, environment: { [input.variable]: String(port) } }])(
      "moves the listener and endpoint for %j",
      async (definition) => {
        const result = await plan(definition);
        expect(result.environment[input.variable]).toBe(String(port));
        expect(result.endpoints).toContainEqual(expect.objectContaining({ port }));
        if (["mysql", "mariadb", "mssql"].includes(type)) {
          expect(result.environment.LANDO_DB_PORT).toBe(String(port));
        }
        if (type === "rabbitmq") {
          expect(result.endpoints).toContainEqual(
            expect.objectContaining({ port: 15672, name: "management" }),
          );
        }
        if (result.healthcheck?.target !== undefined) {
          expect(result.healthcheck.target.port).toBe(port);
        } else {
          expect(JSON.stringify(result.healthcheck?.command)).toContain(String(port));
        }
      },
    );
    test("rejects conflicting port declarations", async () => {
      await expect(plan({ port, environment: { [input.variable]: String(port + 1) } })).rejects.toMatchObject(
        {
          issues: [
            {
              path: ["environment", input.variable],
              message: `${input.variable} is ${port + 1}, but the service listens on ${port}.`,
              suggestion: `Set port: ${port + 1} instead; Lando sets ${input.variable} from port:.`,
            },
          ],
        },
      );
    });
    test("rejects a native variable selecting a different port without port:", async () => {
      await expect(plan({ environment: { [input.variable]: String(port) } })).rejects.toMatchObject({
        issues: [
          {
            path: ["environment", input.variable],
            message: `${input.variable} is ${port}, but the service listens on ${input.defaultPort}.`,
            suggestion: `Set port: ${port} instead; Lando sets ${input.variable} from port:.`,
          },
        ],
      });
    });
    test("accepts a native variable equal to the published default", async () => {
      const result = await plan({ environment: { [input.variable]: String(input.defaultPort) } });
      expect(result.environment[input.variable]).toBe(String(input.defaultPort));
    });
    test("rejects mismatched native variables during resolve before any feature runs", async () => {
      const result = await Effect.runPromise(
        Effect.result(
          input.serviceType.resolve({
            appName: "myapp",
            name: "db",
            service: Schema.decodeUnknownSync(ServiceConfig)({
              type,
              environment: { [input.variable]: String(port) },
            }),
            appRoot: "/srv/apps/port-test",
            metadata: { resolvedAt: "2026-10-19T00:00:00Z", source: "listen-port", runtime: 4 },
          }),
        ),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        if (!(result.failure instanceof ServiceTypeError)) throw new Error("expected ServiceTypeError");
        expect(result.failure.issues).toEqual([
          {
            path: ["environment", input.variable],
            message: `${input.variable} is ${port}, but the service listens on ${input.defaultPort}.`,
            suggestion: `Set port: ${port} instead; Lando sets ${input.variable} from port:.`,
          },
        ]);
      }
    });
    for (const reservedPort of input.reservedPorts ?? []) {
      test(`rejects a native ${input.variable} set to reserved port ${reservedPort}`, async () => {
        await expect(plan({ environment: { [input.variable]: String(reservedPort) } })).rejects.toMatchObject(
          {
            issues: [
              {
                path: ["environment", input.variable],
                message: expect.stringContaining("reserves for its"),
                suggestion: `Remove it and set port: to another TCP port number; Lando sets ${input.variable} from port:.`,
              },
            ],
          },
        );
      });
      test(`rejects reserved port ${reservedPort}`, async () => {
        await expect(plan({ port: reservedPort })).rejects.toMatchObject({
          issues: [
            {
              path: ["port"],
              message: expect.stringContaining("reserves for its"),
              suggestion: "Set port: to another TCP port number.",
            },
          ],
        });
      });
    }
    if (["mysql", "mariadb", "mssql"].includes(type)) {
      test("routes generated tooling to the planned port", async () => {
        const resolution = await Effect.runPromise(
          input.serviceType.resolve({
            appName: "myapp",
            name: "db",
            service: Schema.decodeUnknownSync(ServiceConfig)({
              type,
              port,
              environment: { [input.variable]: String(port) },
            }),
            appRoot: "/srv/apps/port-test",
            metadata: { resolvedAt: "2026-10-19T00:00:00Z", source: "listen-port", runtime: 4 },
          }),
        );
        const task = resolution.tooling?.[type === "mssql" ? "sqlcmd" : type];
        expect(task?.cmd).toContain(type === "mssql" ? `localhost,${port}` : String(port));
      });
    }
    test.each(["", "0", "65536", "1.5", "db", "-1"])("rejects invalid native port %j", async (value) => {
      await expect(plan({ environment: { [input.variable]: value } })).rejects.toMatchObject({
        issues: [
          {
            path: ["environment", input.variable],
            message: `${input.variable} is ${JSON.stringify(value)}, which is not a TCP port number.`,
            suggestion: `Remove it and set port: instead; Lando sets ${input.variable} from port:.`,
          },
        ],
      });
    });
    test("preserves an authored command", async () => {
      const result = await plan({ port, command: ["custom-server", "--custom"] });
      expect(result.command).toEqual(["custom-server", "--custom"]);
    });
    test("preserves an authored entrypoint", async () => {
      const result = await plan({ port, entrypoint: ["custom-entrypoint"] });
      expect(result.entrypoint).toEqual(["custom-entrypoint"]);
      expect(result.command).toBeUndefined();
    });
    if (input.optionFileLauncher !== undefined) {
      const launcher = input.optionFileLauncher;
      test.each([{ port }, { port, environment: { [input.variable]: String(port) } }])(
        "makes the authored port beat an option file for %j",
        async (definition) => {
          const result = await plan({ ...definition, configFiles: { server: "config/my.cnf" } });
          expect(result.command).toEqual([...launcher, `--port=${port}`]);
        },
      );
      test("pins the default port when mounting an option file without port:", async () => {
        const result = await plan({ configFiles: { server: "config/my.cnf" } });
        expect(result.command).toEqual([...launcher, `--port=${input.defaultPort}`]);
      });
      test.each(["command", "entrypoint"])(
        "does not append option-file port flags to authored %s",
        async (field) => {
          const result = await plan({
            port,
            configFiles: { server: "config/my.cnf" },
            [field]: ["custom-server"],
          });
          expect(result[field]).toEqual(["custom-server"]);
          if (field === "entrypoint") expect(result.command).toBeUndefined();
        },
      );
    }
  });
};
