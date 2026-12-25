import { expect, test } from "bun:test";
import { Effect, Result, Schema } from "effect";
import {
  bindToolingShellSite,
  compileInvocationSites,
  compiledValueError,
  consumeSites,
} from "../src/compiled-sites.ts";
import { loadAuthoredDocuments } from "../src/root-compile.ts";

const file = "/app/.lando.yml";
const services = {
  db: { creds: { password: { _tag: "SecretRef", reference: "DB" } } },
  mixed: {
    creds: { password: { _tag: "BoundText", parts: ["pre-", { reference: "MIX", encoding: "raw" }] } },
  },
  plain: { creds: { password: "lando" } },
} as const;

const consume = async (tooling: Readonly<Record<string, unknown>>) => {
  const { document, pendingSites } = await Effect.runPromise(
    loadAuthoredDocuments([{ file, value: { name: "app", tooling } }], { appRoot: "/app", file }),
  );
  const result = consumeSites({
    document,
    pendingSites,
    context: { services },
    scopes: ["services"],
    renderText: true,
  });
  if (Result.isFailure(result)) throw result.failure;
  return result.success;
};

test("a command keeps only the expressions that read a secret for the shell binder", async () => {
  const { document, pendingSites } = await consume({
    secret: { cmd: "echo {{ services.db.creds.password }}" },
    built: { cmds: ["echo {{ services.mixed.creds.password }}"] },
    plain: { cmd: "echo {{ services.plain.creds.password }}" },
    bound: { cmd: "true", env: { PASSWORD: "{{ services.db.creds.password }}" } },
  });
  expect(pendingSites.map(({ path }) => path)).toEqual([
    ["tooling", "secret", "cmd"],
    ["tooling", "built", "cmds", 0],
  ]);
  expect(document).toMatchObject({
    tooling: {
      secret: { cmd: "echo {{ services.db.creds.password }}" },
      plain: { cmd: "echo lando" },
      bound: { env: { PASSWORD: { _tag: "SecretRef", reference: "DB" } } },
    },
  });
});

test("a password that mixes text with a secret is refused in a command with the expression to bind", async () => {
  const { document, pendingSites } = await consume({
    probe: { cmd: "echo {{ services.plain.creds.password }} {{ services.mixed.creds.password }}" },
  });
  const [site] = await Effect.runPromise(compileInvocationSites(pendingSites, { services }, document));
  if (site === undefined) throw new Error("Expected a pending command");
  const bind = Result.try({
    try: () => bindToolingShellSite(site, {}, new Set()),
    catch: (cause) => cause,
  });
  expect(bind).toMatchObject({
    failure: {
      _tag: "ToolingCompileError",
      message:
        "The expression at tooling.probe.cmd builds text around a secret, and a command can take only the secret itself.",
      remediation:
        "Set tooling.probe.env.MIX to {{ services.mixed.creds.password }} and write $MIX in the command. The shell reads it when the task runs.",
    },
  });
});

test("a decode failure blames a secret only at a field that can't hold one", async () => {
  const load = await Effect.runPromise(
    loadAuthoredDocuments(
      [
        {
          file,
          value: {
            name: "app",
            tooling: {
              probe: {
                cmd: ["echo", "{{ app.name }}-{{ services.db.creds.password }}"],
                env: { PASSWORD: "{{ services.db.creds.password }}" },
              },
            },
          },
        },
      ],
      { appRoot: "/app", file },
    ),
  );
  const password = services.db.creds.password;
  const Destination = Schema.Struct({
    tooling: Schema.Struct({
      probe: Schema.Struct({ cmd: Schema.Array(Schema.String), env: Schema.Unknown }),
    }),
  });
  const errorFor = (cmd: unknown) => {
    const value = { tooling: { probe: { cmd: ["echo", cmd], env: { PASSWORD: password } } } };
    const decoded = Schema.decodeUnknownResult(Destination)(value);
    if (Result.isSuccess(decoded)) throw new Error("Expected a decode failure");
    return compiledValueError(new Schema.SchemaError(decoded.failure.issue), {
      filePath: file,
      value,
      pendingSites: load.pendingSites,
    });
  };
  expect(errorFor(password)).toMatchObject({
    path: ["tooling", "probe", "cmd", 1],
    message: "This expression reads a secret, and tooling.probe.cmd[1] can't hold one.",
    remediation: expect.stringContaining(
      "Set tooling.probe.env.DB to the {{ ... }} expression that reads it and read DB",
    ),
  });
  expect(errorFor(7)).toMatchObject({
    path: ["tooling", "probe", "cmd", 1],
    message: expect.not.stringContaining("secret"),
  });
});
