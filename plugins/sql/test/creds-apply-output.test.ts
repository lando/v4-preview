import { expect, test } from "bun:test";
import { type DatabaseCredentialConvergenceResult, Renderer } from "@lando/sdk/services";
import { formatPlainUiDocument } from "@lando/sdk/ui";
import { Effect } from "effect";
import { plugin } from "../src/index.ts";

/** What `lando db:creds:apply` prints for one convergence result. */
const printed = async (result: Partial<DatabaseCredentialConvergenceResult>) => {
  const spec = await plugin.commands?.get("db:creds:apply")?.();
  if (spec?.render === undefined) throw new TypeError("expected db:creds:apply to render its result");
  let text = "";
  const renderer = Renderer.of({
    id: "test",
    capabilities: { color: false, interactive: false, animation: false, notifications: false },
    message: { info: () => Effect.void, warn: () => Effect.void, error: () => Effect.void },
    output: {
      stdout: () => Effect.void,
      stderr: () => Effect.void,
      document: (doc) =>
        Effect.sync(() => {
          text += formatPlainUiDocument(doc);
        }),
    },
  });
  await Effect.runPromise(
    spec
      .render({
        input: { flags: {}, args: {}, argv: [], parsedArgv: [], interaction: "non-interactive" },
        result: { service: "db", family: "mysql", outcome: "planned", changedMembers: [], ...result },
        stdout: "",
        stderr: "",
        exitCode: 0,
      })
      .pipe(Effect.provideService(Renderer, renderer)),
  );
  return text;
};

test.each([
  ["planned", "Would add access to the test databases of db."],
  ["applied", "Added access to the test databases of db."],
] as const)("a %s run that only grants test databases says so", async (outcome, note) => {
  expect(await printed({ outcome })).toContain(note);
});

test.each([{ changedMembers: ["password"] }, { adminAdoption: true }] as const)(
  "a run with other work does not claim test database access (%j)",
  async (result) => {
    expect(await printed(result)).not.toContain("test databases");
  },
);
