import { expect, test } from "bun:test";
import { access, chmod, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { GitRepositoryError } from "@lando/git/repository-error";
import {
  HostApprovalRequiredError,
  LandofileValidationError,
  WorkspaceRequestError,
  WorkspaceSourceError,
} from "@lando/sdk/errors";
import { Effect } from "effect";
import { checkoutEvidence, performCheckout } from "../../src/workspaces/local/checkout.ts";
import { performStop, stopEvidence } from "../../src/workspaces/local/stop.ts";
import { withLocalFixture } from "./local-adapters-fixture.ts";

const absent = async (path: string) => {
  const result = await access(path).then(
    () => "present",
    () => "absent",
  );
  return result;
};

test("checks out the project plan into a clean, private, ignored workspace repository", () =>
  withLocalFixture({}, async (fixture) => {
    fixture.interaction.interactive = true;
    fixture.interaction.answer = true;
    const command = fixture.checkoutCommand();
    expect(await Effect.runPromise(fixture.provide(checkoutEvidence(fixture.host, command)))).toEqual({
      outcome: "not-applied",
    });

    const completed = await Effect.runPromise(fixture.provide(performCheckout(fixture.host, command)));
    if (completed.step !== "checkout") throw new Error("Expected a completed checkout.");
    expect(completed.checkout.root).toBe(fixture.workspaceRoot);
    expect(completed.checkout.gitDir).toBe(join(fixture.workspaceRoot, ".git"));
    expect(await absent(fixture.workspaceRoot)).toBe("present");
    expect(dirname(fixture.workspaceRoot)).toBe(dirname(fixture.projectRoot));
    expect(fixture.git(fixture.workspaceRoot, "symbolic-ref", "--short", "HEAD")).toBe(fixture.workspaceName);
    expect(fixture.git(fixture.workspaceRoot, "rev-parse", "HEAD")).toBe(fixture.commit);
    expect(fixture.git(fixture.workspaceRoot, "status", "--porcelain")).toBe("");
    expect(fixture.git(fixture.workspaceRoot, "check-ignore", ".lando.local.yml")).toBe(".lando.local.yml");
    const override = await readFile(join(fixture.workspaceRoot, ".lando.local.yml"), "utf8");
    expect(override).toContain(`name: ${fixture.expectedWorkspaceName}`);
    expect(override).toContain(fixture.isolationSlug);
    expect(override).toContain(fixture.workspaceId);

    expect(fixture.interaction.confirmCalls).toEqual([]);
    expect(fixture.planCalls[0]).toMatchObject({
      root: fixture.projectRoot,
      options: { capabilities: "available", purpose: "existing", readOnly: true },
    });
    expect(await Effect.runPromise(fixture.provide(checkoutEvidence(fixture.host, command)))).toEqual({
      outcome: "complete",
      completed: { step: "checkout", checkout: completed.checkout },
    });
    const foreign = await Effect.runPromise(
      Effect.flip(
        fixture.provide(
          checkoutEvidence(fixture.host, {
            ...command,
            entry: { step: "checkout", token: "another-creation" },
          }),
        ),
      ),
    );
    expect(foreign).toBeInstanceOf(WorkspaceRequestError);
    expect(foreign).toMatchObject({
      reason: "name-in-use",
      message: expect.stringContaining(fixture.workspaceRoot),
    });
  }));

test("an interrupted stop of a workspace without a checkout can be finished", () =>
  withLocalFixture({}, async (fixture) => {
    const command = { ...fixture.checkoutCommand(), entry: { step: "stop", token: "stop-token" } } as const;

    expect(await Effect.runPromise(fixture.provide(stopEvidence(fixture.host, command)))).toEqual({
      outcome: "not-applied",
    });
    expect(await Effect.runPromise(fixture.provide(performStop(fixture.host, command, true)))).toEqual({
      step: "stop",
    });
  }));

test("refuses a foreign folder at the workspace path and leaves it alone", () =>
  withLocalFixture({}, async (fixture) => {
    await mkdir(fixture.workspaceRoot, { recursive: true });
    await writeFile(join(fixture.workspaceRoot, "mine"), "keep\n");
    const failure = await Effect.runPromise(
      Effect.flip(fixture.provide(performCheckout(fixture.host, fixture.checkoutCommand()))),
    );
    expect(failure).toBeInstanceOf(WorkspaceRequestError);
    expect(failure).toMatchObject({
      reason: "name-in-use",
      message: expect.stringContaining("The workspace folder already exists."),
    });
    expect(failure.message).toContain(fixture.workspaceRoot);
    expect(await readFile(join(fixture.workspaceRoot, "mine"), "utf8")).toBe("keep\n");
  }));

test("never takes a link for the workspace's folder, even when it leads to that folder", () =>
  withLocalFixture({}, async (fixture) => {
    const command = fixture.checkoutCommand();
    const evidence = () => Effect.runPromise(fixture.provide(checkoutEvidence(fixture.host, command)));
    await Effect.runPromise(fixture.provide(performCheckout(fixture.host, command)));
    const elsewhere = join(fixture.parent, "elsewhere", "tree");
    await mkdir(dirname(elsewhere));
    await rename(fixture.workspaceRoot, elsewhere);
    await symlink(elsewhere, fixture.workspaceRoot);
    const failure = await evidence().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      _tag: "WorkspaceRequestError",
      reason: "name-in-use",
      message: expect.stringMatching(/^A link is at the workspace's path.*fix-cart/u),
      remediation: expect.stringContaining("Move that folder or link away"),
    });

    await rm(fixture.workspaceRoot);
    await rename(elsewhere, fixture.workspaceRoot);
    expect(await evidence()).toMatchObject({ outcome: "complete" });
  }));

test("shows a Git failure from checkout as the Git error and leaves no folder", () =>
  withLocalFixture({}, async (fixture) => {
    const missing = "f".repeat(40);
    const command = fixture.checkoutCommand(
      fixture.workspaceState({ commit: missing }),
      fixture.create({ commit: missing }),
    );
    const failure = await Effect.runPromise(
      Effect.flip(fixture.provide(performCheckout(fixture.host, command))),
    );
    expect(failure).toBeInstanceOf(GitRepositoryError);
    expect(failure).toMatchObject({ reason: "commit-missing" });
    expect(await absent(fixture.workspaceRoot)).toBe("absent");
  }));

test("turns a project plan failure into not-an-app with the original message", () =>
  withLocalFixture({}, async (fixture) => {
    fixture.setProjectPlanError(
      new LandofileValidationError({
        message: "The project Landofile is broken.",
        file: join(fixture.projectRoot, ".lando.yml"),
        issues: [],
        remediation: "Fix the Landofile.",
      }),
    );
    const failure = await Effect.runPromise(
      Effect.flip(fixture.provide(performCheckout(fixture.host, fixture.checkoutCommand()))),
    );
    expect(failure).toBeInstanceOf(WorkspaceSourceError);
    expect(failure).toMatchObject({ reason: "not-an-app", message: "The project Landofile is broken." });
    expect(await absent(fixture.workspaceRoot)).toBe("absent");
  }));

test("maps a prepare override failure to git-failed with its message", () =>
  withLocalFixture({}, async (fixture) => {
    await fixture.projectFile(".lando.local.ts", 'export default { name: "x" };\n');
    fixture.git(fixture.projectRoot, "add", "-A");
    fixture.git(fixture.projectRoot, "commit", "-qm", "local ts");
    const commit = fixture.git(fixture.projectRoot, "rev-parse", "HEAD");
    const command = fixture.checkoutCommand(fixture.workspaceState({ commit }), fixture.create({ commit }));
    const failure = await Effect.runPromise(
      Effect.flip(fixture.provide(performCheckout(fixture.host, command))),
    );
    expect(failure).toBeInstanceOf(GitRepositoryError);
    expect(failure).toMatchObject({
      reason: "git-failed",
      message: expect.stringContaining(".lando.local.ts"),
    });
    expect(await absent(fixture.workspaceRoot)).toBe("absent");
  }));

test("passes a missing project approval through with its own remediation and never asks", () =>
  withLocalFixture({}, async (fixture) => {
    const approval = new HostApprovalRequiredError({
      appRoot: fixture.projectRoot,
      items: [{ kind: "plan-exposure", file: join(fixture.projectRoot, ".lando.ts"), path: [] }],
      message: "This project needs your approval to use your computer.",
      remediation:
        "Review the listed items, then run `lando app:trust`, or pass `--trust-project` to a command that asks for approval, such as `lando start`.",
    });
    fixture.setProjectPlanError(approval);
    fixture.interaction.interactive = true;
    fixture.interaction.answer = true;
    const failure = await Effect.runPromise(
      Effect.flip(fixture.provide(performCheckout(fixture.host, fixture.checkoutCommand()))),
    );
    expect(failure).toBe(approval);
    expect(failure.remediation).toContain("lando app:trust");
    expect(fixture.interaction.confirmCalls).toEqual([]);
    expect(await absent(fixture.workspaceRoot)).toBe("absent");
  }));

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a parent folder that became read-only is a Git failure that names it",
  () =>
    withLocalFixture({}, async (fixture) => {
      await chmod(fixture.parent, 0o555);
      try {
        const failure = await Effect.runPromise(
          Effect.flip(fixture.provide(performCheckout(fixture.host, fixture.checkoutCommand()))),
        );
        expect(failure).toBeInstanceOf(GitRepositoryError);
        expect(failure).toMatchObject({
          reason: "git-failed",
          paths: expect.arrayContaining([expect.stringContaining(fixture.parent)]),
        });
      } finally {
        await chmod(fixture.parent, 0o755);
      }
    }),
);
