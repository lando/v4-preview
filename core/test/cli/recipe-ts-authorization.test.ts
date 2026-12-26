import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { InteractionService, PathsService, RuntimeCwd } from "@lando/sdk/services";
import { Effect } from "effect";
import { metaRecipesValidateSpec } from "../../src/cli/command-specs/meta-recipes.ts";
import { validateEventCommandInput } from "../../src/cli/event-command-input.ts";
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
    `export default { id: "small", title: "Small", description: "Local", version: "1.0.0", config: { lando: "^4" } };\n`,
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
      InteractionService | RuntimeCwd | PathsService
    >
  ).pipe(
    Effect.provideService(CliInvocation, {
      ...processInvocationDefaults,
      cwd: root,
      io: { ...createBufferedRendererIO({ isTTY: true }), stdinIsTTY: true },
    }),
    Effect.provideService(InteractionService, terminal(answer)),
    Effect.provideService(RuntimeCwd, root),
    Effect.provideService(
      PathsService,
      makeLandoPaths({
        userDataRoot: join(root, "data"),
        userCacheRoot: join(root, "cache"),
        userConfRoot: join(root, "conf"),
      }),
    ),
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

const refused = (path: string, reason: string) => ({
  _tag: "RecipeTrustRequiredError",
  reason,
  path: join(path, "recipe.ts"),
});

test("an MCP caller cannot trust a local recipe.ts, even with the trust flag", async () => {
  const path = await recipeTs();
  const failure = await validate({ args: { path }, flags: { trust: true }, resultFormat: "json" }, true);
  expect(failure).toMatchObject(refused(path, "caller-not-authorized"));
  expect(failure.remediation).toContain("host terminal");
});

test("a Landofile event step cannot trust a local recipe.ts, even with --trust at an interactive host", async () => {
  const path = await recipeTs();
  const input = await Effect.runPromise(
    validateEventCommandInput(metaRecipesValidateSpec, {
      flags: { trust: true },
      args: { path },
      raw: [],
    }),
  );
  expect(await validate(input, true)).toMatchObject(refused(path, "caller-not-authorized"));
});

test("a declined terminal confirmation is reported as declined", async () => {
  const path = await recipeTs();
  const failure = await validate(cliInput(path, {}), false);
  expect(failure).toMatchObject(refused(path, "declined"));
  expect(failure.remediation).toContain("--trust");
});

test.each([
  ["--no-interactive", { "no-interactive": true }, true],
  ["a non-interactive terminal", {}, undefined],
] as const)(
  "a native invocation under %s refuses with remediation to pass --trust",
  async (_case, flags, answer) => {
    const path = await recipeTs();
    const failure = await validate(cliInput(path, flags), answer);
    expect(failure).toMatchObject(refused(path, "non-interactive"));
    expect(failure.remediation).toContain("--trust");
  },
);

test("the native --trust flag and an accepted confirmation, also under --format=json, evaluate the recipe", async () => {
  const path = await recipeTs();
  for (const [input, answer] of [
    [cliInput(path, { trust: true }), undefined],
    [cliInput(path, {}), true],
    [{ ...cliInput(path, {}), resultFormat: "json", rendererMode: "json" }, true],
  ] as const) {
    const result = await Effect.runPromise(inTerminal(input, answer));
    expect(result).toMatchObject({ readiness: "ready", historyEligible: false });
  }
});
