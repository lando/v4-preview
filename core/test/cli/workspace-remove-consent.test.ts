import { describe, expect, test } from "bun:test";
import type { RemovalPreview } from "@lando/engine/workspaces/local";
import { AbsolutePath } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import { confirmWorkspaceRemoval } from "../../src/cli/commands/apps-workspace-remove.ts";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context.ts";
import { makeTestInteractionService } from "../../src/testing/interaction.ts";

const folder = AbsolutePath.make("/home/me/shop.workspaces/fix-cart-3f2a9c1e");
const plain: RemovalPreview = {
  name: "fix-cart",
  folder,
  folderState: "created",
  running: false,
  volumes: ["shop-fix-cart_database"],
  volumesUnlisted: false,
  entries: [],
  repositories: [],
  reflogCommits: [],
  leavesLfsContent: false,
};
const withIgnored = { ...plain, entries: ["node_modules", ".env"], repositories: ["node_modules/acme"] };
const many = (count: number) => Array.from({ length: count }, (_, at) => `ignored-${at + 1}`);

const ask = async (
  preview: RemovalPreview,
  flags: Readonly<Record<string, string | boolean>> = {},
  answer: boolean | "no terminal" = true,
  env: NodeJS.ProcessEnv = {},
) => {
  const questions: string[] = [];
  const result = await Effect.runPromise(
    confirmWorkspaceRemoval({ hostIo: "cli", flags: { ...flags } }, preview).pipe(
      Effect.provideService(InteractionService, {
        ...makeTestInteractionService().service,
        isInteractive: Effect.succeed(answer !== "no terminal"),
        confirm: ({ message }) =>
          Effect.sync(() => {
            questions.push(message);
            return answer === true;
          }),
      }),
      Effect.provideService(CliInvocation, { ...processInvocationContext(), env }),
      Effect.result,
    ),
  );
  return {
    questions,
    confirmed: Option.getOrUndefined(Result.getSuccess(result)),
    refusal: Option.getOrUndefined(Result.getFailure(result)),
  };
};

describe("who may say yes to a removal", () => {
  test("a yes in a terminal covers the entries that the question names", async () => {
    const { questions, confirmed } = await ask(withIgnored);
    expect(confirmed).toEqual(["node_modules", ".env", "node_modules/acme"]);
    expect(questions).toEqual([
      [
        "Removing workspace fix-cart deletes:",
        `  Folder          ${folder}`,
        "  Volumes         shop-fix-cart_database",
        "  Ignored         node_modules, .env",
        "  Git repository  node_modules/acme, with every commit only it has",
        "Its commits are brought into this project first. No Landofile events run.",
        "Remove workspace fix-cart?",
      ].join("\n"),
    ]);
  });

  test("20 entries fit in the question, and more need the flag", async () => {
    expect((await ask({ ...plain, entries: many(20) })).confirmed).toHaveLength(20);
    // The engine refuses what this list lacks, and names the flag.
    expect(await ask({ ...plain, entries: many(21) })).toMatchObject({ questions: [], confirmed: [] });
    const { questions, confirmed } = await ask({ ...plain, entries: many(23) }, { "include-ignored": true });
    expect(confirmed).toHaveLength(23);
    expect(questions[0]).toContain("ignored-20 and 3 more\n");
    expect(questions[0]).not.toContain("ignored-21");
  });

  test("--yes alone never covers ignored files", async () => {
    expect(await ask(withIgnored, { yes: true })).toMatchObject({ questions: [], confirmed: [] });
    expect((await ask(withIgnored, { yes: true, "include-ignored": true })).confirmed).toHaveLength(3);
    expect((await ask(plain, { yes: true })).confirmed).toEqual([]);
  });

  test.each<{
    readonly why: string;
    readonly flags: Readonly<Record<string, string | boolean>>;
    readonly answer: boolean | "no terminal";
    readonly env?: NodeJS.ProcessEnv;
  }>([
    { why: "no terminal", flags: {}, answer: "no terminal" },
    { why: "JSON output", flags: { format: "json" }, answer: true },
    { why: "--no-interactive", flags: { "no-interactive": true }, answer: true },
    { why: "CI", flags: {}, answer: true, env: { CI: "true" } },
  ])("$why never asks, and names every flag it needs", async ({ flags, answer, env }) => {
    const { questions, refusal } = await ask(withIgnored, flags, answer, env);
    expect(questions).toEqual([]);
    expect(refusal).toMatchObject({
      _tag: "CommandConfirmationError",
      reason: "non-interactive",
      remediation: "lando workspace:remove fix-cart --yes --include-ignored",
      steps: [
        "Bring the commits of workspace fix-cart into this project.",
        "Delete volume shop-fix-cart_database.",
        "Delete the folder of workspace fix-cart.",
        "Delete ignored node_modules.",
        "Delete ignored .env.",
        "Delete ignored node_modules/acme.",
      ],
    });
    expect(JSON.stringify(refusal)).not.toContain(folder);
    expect((await ask(plain, flags, answer, env)).refusal?.remediation).toBe(
      "lando workspace:remove fix-cart --yes",
    );
    expect((await ask(plain, { ...flags, request: "req_1" }, answer, env)).refusal?.remediation).toBe(
      "lando workspace:remove fix-cart --yes",
    );
  });

  test("a no cancels", async () => {
    expect((await ask(plain, {}, false)).refusal).toMatchObject({
      reason: "declined",
      message: "Command cancelled; nothing was changed.",
      remediation: "lando workspace:remove fix-cart --yes",
    });
  });
});

describe("what the question says", () => {
  const question = async (preview: Partial<RemovalPreview>) =>
    (await ask({ ...plain, ...preview })).questions[0]?.split("\n") ?? [];

  test("a running app, and what no commit keeps", async () => {
    const lines = await question({ running: true, reflogCommits: many(14), leavesLfsContent: true });
    expect(lines).toContain("The workspace is running and is stopped first.");
    expect(lines).toContain(
      "14 commits that only Git's reflog remembers (after a reset, an amend or a dropped stash) are not kept.",
    );
    expect(lines).toContain("Git LFS content made in this workspace is not copied. Push it first.");
    expect(await question({ reflogCommits: many(1) })).toContain(
      "1 commit that only Git's reflog remembers (after a reset, an amend or a dropped stash) is not kept.",
    );
  });

  test("volumes that a runtime at rest cannot list", async () => {
    expect(await question({ volumes: [], volumesUnlisted: true })).toContain(
      "  Volumes  all it has; Lando cannot list them while the runtime is not running",
    );
  });

  test.each([
    [true, "this project has it"],
    [false, "this project does not have it"],
  ])("a folder that is gone", async (inProject, known) => {
    const lines = await question({
      folderState: "absent",
      lastCommit: { commit: "a41c9d2".padEnd(40, "0"), inProject },
    });
    expect(lines).toEqual([
      "Removing workspace fix-cart deletes:",
      "  Volumes  shop-fix-cart_database",
      `Its folder ${folder} is gone, so Lando could not check it for uncommitted files or bring its commits home.`,
      `The last commit Lando knows of it is a41c9d2; ${known}.`,
      "No Landofile events run.",
      "Remove workspace fix-cart?",
    ]);
  });

  test("a folder that is not the workspace's stays", async () => {
    expect(
      await question({
        folderState: "foreign",
        lastCommit: { commit: "a41c9d2".padEnd(40, "0"), inProject: true },
      }),
    ).toContain(
      `The folder at ${folder} is not the one Lando created, so it is left alone. Lando could not check the workspace's own folder for uncommitted files or bring its commits home.`,
    );
  });

  test("a name in the folder cannot forge a line", async () => {
    const lines = await question({ entries: ["a\nRemove nothing?"] });
    expect(lines).toContain("  Ignored  a\\u000aRemove nothing?");
  });
});
