import { expect } from "bun:test";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect, Schema } from "effect";

/** Runs a command that has to succeed, with the secret sources in `env`, and returns its output. */
export const runWith = (context: ScenarioContext, env: Readonly<Record<string, string | undefined>>) =>
  Effect.fnUntraced(function* (command: string | readonly string[]) {
    const run = yield* context.runCli(command, { env });
    expect(run.exitCode, `${run.command.join(" ")}\n${run.stderr}${run.stdout.slice(0, 2400)}`).toBe(0);
    return run.stdout;
  });

export const podman = (path: string) =>
  Effect.promise(async () => {
    const response = await fetch(`http://podman${path}`, {
      unix: process.env.LANDO_TEST_PODMAN_SOCKET ?? "",
    });
    expect(response.status, path).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  });

/** What podman reports about one run of a container: another id or start time means another run. */
export const RunOf = Schema.fromJsonString(
  Schema.Struct({
    Id: Schema.String,
    State: Schema.Struct({ Running: Schema.Boolean, StartedAt: Schema.String }),
  }),
);

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
/** The result a streaming `--format=json` command prints last. */
export const envelopeOf = (stdout: string) => {
  const last = decodeJson(stdout.trimEnd().split("\n").at(-1) ?? "");
  return last._tag === "result" ? Schema.decodeUnknownSync(Schema.JsonObject)(last.envelope) : last;
};
