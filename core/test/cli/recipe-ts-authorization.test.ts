import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { InteractionService } from "@lando/sdk/services";
import { Effect } from "effect";
import { metaRecipesValidateSpec } from "../../src/cli/command-specs/meta/recipes/validate.ts";
import { CliInvocation, processInvocationDefaults } from "../../src/runtime/invocation-context.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

let root = "";

const recipeTs = async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "recipe-ts-authorization-")));
  roots.push(root);
  const source = join(root, "small");
  await mkdir(source);
  await Bun.write(
    join(source, "recipe.ts"),
    `export default { id: "small", title: "Small", description: "Local", version: "1.0.0", config: { runtime: 4 } };\n`,
  );
  return source;
};

// A terminal whose only answer to the recipe.ts question is the one given; no answer means no prompting.
const terminal = (answer: boolean | undefined) =>
  InteractionService.of({
    id: "test",
    isInteractive: Effect.succeed(answer !== undefined),
    prompt: () => Effect.die("unexpected prompt"),
    promptAll: () => Effect.die("unexpected promptAll"),
    confirm: () => (answer === undefined ? Effect.die("unexpected confirm") : Effect.succeed(answer)),
    select: () => Effect.die("unexpected select"),
    secret: () => Effect.die("unexpected secret"),
  });

type ValidateResult = Effect.Success<ReturnType<typeof metaRecipesValidateSpec.run>>;

// Inspect from the recipe's parent so the preview's destination holds no Landofile.
const inTerminal = (input: unknown, answer?: boolean) =>
  (
    metaRecipesValidateSpec.run(input) as Effect.Effect<
      ValidateResult,
      { readonly _tag: string; readonly message: string; readonly remediation?: string },
      InteractionService
    >
  ).pipe(
    Effect.provideService(CliInvocation, {
      ...processInvocationDefaults,
      cwd: root,
      io: { ...createBufferedRendererIO({ isTTY: true }), stdinIsTTY: true },
    }),
    Effect.provideService(InteractionService, terminal(answer)),
  );

const validate = (input: unknown, answer?: boolean) =>
  Effect.runPromise(Effect.flip(inTerminal(input, answer)));

const cliInput = (path: string, flags: Record<string, unknown>) => ({
  args: { path },
  flags,
  hostIo: "cli",
  resultFormat: "text",
  rendererMode: "plain",
});

test("a caller without a host terminal cannot trust a local recipe.ts, even with the trust flag", async () => {
  const path = await recipeTs();
  const failure = await validate({ args: { path }, flags: { trust: true }, resultFormat: "json" });
  expect(failure).toMatchObject({
    _tag: "InteractionRequiredError",
    message:
      "A local recipe.ts can only be trusted from a host terminal; this caller cannot grant that permission.",
  });
  expect(failure.remediation).toContain("host terminal");
});

test("a declined terminal confirmation is reported as declined", async () => {
  const path = await recipeTs();
  const failure = await validate(cliInput(path, {}), false);
  expect(failure).toMatchObject({
    _tag: "InteractionRequiredError",
    message: "Evaluation of the local recipe.ts was declined.",
  });
});

test("a native invocation that cannot ask says to confirm in a terminal or pass --trust", async () => {
  const path = await recipeTs();
  const failure = await validate({ ...cliInput(path, {}), resultFormat: "json" });
  expect(failure).toMatchObject({
    _tag: "InteractionRequiredError",
    message: "Loading a local recipe.ts requires permission to run its TypeScript on the host.",
  });
  expect(failure.remediation).toContain("--trust");
});

test("the native --trust flag and an accepted confirmation both evaluate the recipe", async () => {
  const path = await recipeTs();
  for (const [flags, answer] of [
    [{ trust: true }, undefined],
    [{}, true],
  ] as const) {
    const result = await Effect.runPromise(inTerminal(cliInput(path, flags), answer));
    expect(result).toMatchObject({ readiness: "ready", historyEligible: false });
  }
});
