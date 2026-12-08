import { describe, expect, test } from "bun:test";
import { type ScratchAcquireInput, ScratchAppService } from "@lando/core/services";
import { MalformedCliFlagValueError, ScratchAppError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { appsScratchStartSpec } from "../../src/cli/command-specs/apps/scratch/start.ts";
import { scratchStart, scratchStartOptionsFromInput } from "../../src/cli/commands/scratch.ts";
import { scratchRunOptionsFromInput } from "../../src/cli/commands/scratch-run-input.ts";
import { compiledCommandInputFromArgv } from "../../src/cli/compiled-input.ts";
import { validateEventCommandInput } from "../../src/cli/event-command-input.ts";
import { makeLandoRuntime } from "../../src/runtime/layer.ts";

const parseScratchStartArgv = (argv: ReadonlyArray<string>) =>
  scratchStartOptionsFromInput(compiledCommandInputFromArgv("apps:scratch:start", argv));

const failureTag = async <A, E>(effect: Effect.Effect<A, E, ScratchAppService>): Promise<string> => {
  const result = await Effect.runPromise(
    effect.pipe(Effect.provide(makeLandoRuntime({ bootstrap: "scratch" })), Effect.result),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Success") throw new Error("expected scratch start to fail");
  return (result.failure as { readonly _tag?: string })._tag ?? "";
};

describe("apps:scratch:start recipe flag mapping", () => {
  test("scratchStartOptionsFromInput maps recipe answer/option/yes/no-interactive flags", () => {
    const options = scratchStartOptionsFromInput({
      flags: {
        from: "lamp",
        answer: ["php=8.2", "name=ignored"],
        option: ["php=8.4"],
        answers: "answers.json",
        yes: true,
        interactive: true,
        "no-interactive": true,
      },
    });
    expect(options.from).toBe("lamp");
    expect(options.yes).toBe(true);
    expect(options.answersFile).toBe("answers.json");
    expect(options.nonInteractive).toBe(false);
    // --option wins over --answer on a key collision (merge order: answers then options).
    expect(options.answers).toEqual({ php: "8.4", name: "ignored" });
  });

  test("parseScratchStartArgv maps native scratch flags", () => {
    const options = parseScratchStartArgv([
      "--from",
      "lamp",
      "--answer",
      "php=8.2",
      "--answer",
      "name=ignored",
      "--option",
      "php=8.4",
      "--answers",
      "answers.json",
      "--yes",
      "--interactive",
      "--no-interactive",
    ]);
    expect(options.from).toBe("lamp");
    expect(options.yes).toBe(true);
    expect(options.answersFile).toBe("answers.json");
    expect(options.nonInteractive).toBe(false);
    expect(options.answers).toEqual({ php: "8.4", name: "ignored" });
  });

  test("maps scratch lifecycle, copy, and hostname flags", () => {
    const options = parseScratchStartArgv([
      "--fork",
      "--exclude",
      "coverage/",
      "--exclude=tmp/*.log",
      "--keep-on-failure",
      "--no-local-overrides",
      "--no-hostname-suffix",
      "--hostname",
      "api.example.test",
      "--hostname=admin.example.test",
    ]);

    expect(options.excludes).toEqual(["coverage/", "tmp/*.log"]);
    expect(options.keepOnFailure).toBe(true);
    expect(options.noLocalOverrides).toBe(true);
    expect(options.noHostnameSuffix).toBe(true);
    expect(options.hostnames).toEqual(["api.example.test", "admin.example.test"]);
  });

  test("rejects passing both --fork and --from", async () => {
    expect(await failureTag(scratchStart({ fork: true, from: "lamp" }))).toBe("ScratchSourceUnresolvedError");
  });
});

describe("apps:scratch:start --isolate flag mapping", () => {
  test("scratchStartOptionsFromInput reads a valid isolate mode and defaults to undefined", () => {
    expect(scratchStartOptionsFromInput({ flags: { fork: true, isolate: "full" } }).isolate).toBe("full");
    expect(scratchStartOptionsFromInput({ flags: { fork: true, isolate: "baked" } }).isolate).toBe("baked");
    expect(scratchStartOptionsFromInput({ flags: { fork: true, isolate: "cwd" } }).isolate).toBe("cwd");
    expect(scratchStartOptionsFromInput({ flags: { fork: true } }).isolate).toBeUndefined();
    expect(scratchStartOptionsFromInput({ flags: { fork: true, isolate: "bogus" } }).isolate).toBeUndefined();
  });

  test("parseScratchStartArgv mirrors valid --isolate parsing and rejects invalid modes", () => {
    expect(parseScratchStartArgv(["--fork", "--isolate", "full"]).isolate).toBe("full");
    expect(parseScratchStartArgv(["--fork", "--isolate=full"]).isolate).toBe("full");
    expect(parseScratchStartArgv(["--fork", "--isolate=baked"]).isolate).toBe("baked");
    expect(parseScratchStartArgv(["--fork", "--isolate=cwd"]).isolate).toBe("cwd");
    expect(parseScratchStartArgv(["--fork"]).isolate).toBeUndefined();
    expect(() => parseScratchStartArgv(["--fork", "--isolate=bogus"])).toThrow(MalformedCliFlagValueError);
  });
});

describe("apps:scratch:start --mount-cwd / --share-global-storage flag mapping", () => {
  test("scratchStartOptionsFromInput reads a named mount and share-global-storage", () => {
    expect(scratchStartOptionsFromInput({ flags: { fork: true } }).cwdMountTarget).toBeUndefined();
    expect(scratchStartOptionsFromInput({ flags: { fork: true } }).shareGlobalStorage).toBeUndefined();
    expect(scratchStartOptionsFromInput({ flags: { fork: true, "mount-cwd": "" } }).cwdMountTarget).toBe("");
    expect(
      scratchStartOptionsFromInput({ flags: { fork: true, "mount-cwd": "/srv/site" } }).cwdMountTarget,
    ).toBe("/srv/site");
    expect(
      scratchStartOptionsFromInput({ flags: { fork: true, "share-global-storage": true } })
        .shareGlobalStorage,
    ).toBe(true);
  });

  test("parseScratchStartArgv maps mount-cwd and share-global-storage", () => {
    expect(parseScratchStartArgv(["--fork", "--mount-cwd=/srv/site"]).cwdMountTarget).toBe("/srv/site");
    expect(parseScratchStartArgv(["--fork"]).cwdMountTarget).toBeUndefined();
    expect(parseScratchStartArgv(["--fork", "--share-global-storage"]).shareGlobalStorage).toBe(true);
    expect(parseScratchStartArgv(["--fork"]).shareGlobalStorage).toBeUndefined();
  });
});

describe("apps:scratch:start --trust", () => {
  // Records what the command hands the scratch service, then stops before any runtime work.
  const acquireInputFor = async (input: unknown): Promise<ScratchAcquireInput | undefined> => {
    let captured: ScratchAcquireInput | undefined;
    const service = ScratchAppService.of({
      kind: "scratch",
      root: Effect.die("unexpected root"),
      ensureRoot: Effect.die("unexpected ensureRoot"),
      synthesizeId: () => Effect.die("unexpected synthesizeId"),
      paths: () => Effect.die("unexpected paths"),
      acquire: (acquireInput) => {
        captured = acquireInput;
        return Effect.fail(new ScratchAppError({ message: "stop", remediation: "None." }));
      },
      resolveById: () => Effect.die("unexpected resolveById"),
      info: () => Effect.die("unexpected info"),
      list: () => Effect.die("unexpected list"),
      start: () => Effect.die("unexpected start"),
      stop: () => Effect.die("unexpected stop"),
      destroy: () => Effect.die("unexpected destroy"),
      gc: () => Effect.die("unexpected gc"),
    });
    await Effect.runPromise(
      (appsScratchStartSpec.run(input) as Effect.Effect<unknown, unknown, ScratchAppService>).pipe(
        Effect.provideService(ScratchAppService, service),
        Effect.result,
      ),
    );
    return captured;
  };

  test("lets the native CLI authorize a local recipe.ts", async () => {
    const input = compiledCommandInputFromArgv("apps:scratch:start", [
      "--from",
      "./tool-runner-ts",
      "--detach",
      "--trust",
    ]);
    expect((await acquireInputFor(input))?.recipeTsConsent).toBe("granted");
  });

  test("other native input may ask, and --yes keeps it from asking without granting trust", async () => {
    const input = compiledCommandInputFromArgv("apps:scratch:start", [
      "--from",
      "./tool-runner-ts",
      "--detach",
      "--yes",
    ]);
    const acquired = await acquireInputFor(input);
    expect(acquired?.source).toEqual({ kind: "recipe", ref: "./tool-runner-ts" });
    expect(acquired).toMatchObject({ yes: true, recipeTsConsent: "ask" });
  });

  test("gives an MCP caller no recipe.ts authority, even with --trust", async () => {
    const acquired = await acquireInputFor({
      flags: { from: "./tool-runner-ts", detach: true, trust: true },
    });
    expect(acquired?.source).toEqual({ kind: "recipe", ref: "./tool-runner-ts" });
    expect(acquired).not.toHaveProperty("recipeTsConsent");
  });

  test("gives a Landofile event step no recipe.ts authority, even with --trust and --interactive", async () => {
    const input = await Effect.runPromise(
      validateEventCommandInput(appsScratchStartSpec, {
        flags: { from: "./tool-runner-ts", detach: true, trust: true, interactive: true },
        args: {},
        raw: [],
      }),
    );
    const acquired = await acquireInputFor(input);
    expect(acquired?.source).toEqual({ kind: "recipe", ref: "./tool-runner-ts" });
    expect(acquired).not.toHaveProperty("recipeTsConsent");
  });

  test.each([
    [
      "native --trust",
      compiledCommandInputFromArgv("apps:scratch:run", ["--trust", "--", "true"]),
      "granted",
    ],
    ["native", compiledCommandInputFromArgv("apps:scratch:run", ["--", "true"]), "ask"],
    ["MCP or event step with --trust", { flags: { trust: true }, args: { command: ["true"] } }, undefined],
  ] as const)("apps:scratch:run gives %s input the same authority", (_case, input, authority) => {
    expect(scratchRunOptionsFromInput(input).recipeTsConsent).toBe(authority);
  });
});
