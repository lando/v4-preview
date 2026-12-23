import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type TemplateConsentEvidence,
  grantTemplateConsent,
  listTemplateConsents,
  revokeTemplateConsent,
  templateConsentMatches,
} from "@lando/engine/templates/consent-receipts";
import { stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { makePlainRenderer } from "@lando/renderer/runtime";
import { compileTemplateSource } from "@lando/scaffold/template";
import {
  InteractionCancelledError,
  InteractionUnavailableError,
  TemplateConsentRequiredError,
} from "@lando/sdk/errors";
import {
  InteractionService,
  type InteractionServiceShape,
  Renderer,
  type SelectSpec,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Result, Schema } from "effect";
import { approvalSummary, authorize } from "../../src/cli/templates/consent.ts";
import { type RemotePlannedRun, remoteConsentScope } from "../../src/cli/templates/consent-evidence.ts";
import { renderTemplateConsentReview } from "../../src/cli/templates/consent-review.ts";
import type { LoadedTemplate, RemoteTemplate } from "../../src/cli/templates/files.ts";
import type { TemplateSourceFileDigest } from "../../src/cli/templates/plan.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";
import { admitRemote, planRemote } from "./fixtures/remote-plan.ts";

const renderedSource = "# {{ destination.name }}\n";
const copiedSource = new Uint8Array([0, 255]);

const roots: string[] = [];
const remote = async (subdir?: string) => {
  const directory = await mkdtemp(join(tmpdir(), "lando-remote-consent-"));
  roots.push(directory);
  const project = subdir === undefined ? directory : join(directory, subdir);
  await mkdir(join(project, "files"), { recursive: true });
  await Bun.write(
    join(project, "template.yml"),
    "id: demo\ntitle: Demo\ndescription: Demo project\nversion: 1.0.0\n",
  );
  await Bun.write(join(project, "files", "README.md.tmpl"), renderedSource);
  await Bun.write(join(project, "files", "icon.bin"), copiedSource);
  const template = await Effect.runPromise(admitRemote(directory, subdir));
  const destination = join(directory, "site");
  const plan = await Effect.runPromise(planRemote(template, destination));
  return { directory, project, template, destination, plan };
};

const invocation = (io: ReturnType<typeof createBufferedRendererIO>) => ({
  cwd: process.cwd(),
  env: {},
  io,
  setExitCode: () => undefined,
});

const interactive = (overrides: Partial<InteractionServiceShape> = {}): InteractionServiceShape => ({
  ...makeInteractionService(),
  isInteractive: Effect.succeed(true),
  ...overrides,
});

const selectChoice = (
  choice: "cancel" | "once" | "trust",
  seen: SelectSpec[],
): Partial<InteractionServiceShape> => ({
  select: <A extends string | number | boolean>(spec: SelectSpec<A>) =>
    Effect.sync(() => {
      seen.push(spec as SelectSpec);
      const selected = spec.choices
        .map((item) => (typeof item === "object" ? item.value : item))
        .find((value) => value === choice);
      if (selected === undefined) throw new Error(`Choice ${choice} was not offered`);
      return selected;
    }),
});

const runAuthorize = <A>(
  effect: Effect.Effect<A, unknown, InteractionService | StateStore | Renderer>,
  options: {
    readonly interaction?: InteractionServiceShape;
    readonly stateStore?: StateStoreShape;
    readonly io?: ReturnType<typeof createBufferedRendererIO>;
  } = {},
) => {
  const io = options.io ?? createBufferedRendererIO();
  return Effect.runPromise(
    Effect.result(
      effect.pipe(
        Effect.provideService(InteractionService, options.interaction ?? makeInteractionService()),
        Effect.provideService(StateStore, options.stateStore ?? makeTestStateStore().service),
        Effect.provideService(Renderer, makePlainRenderer(io)),
        Effect.provideService(CliInvocation, invocation(io)),
      ),
    ),
  );
};

/** Consent for a new project, which always has source evidence to save. */
const newProjectConsent = (template: RemoteTemplate, canonicalDestination: string, plan: RemotePlannedRun) =>
  remoteConsentScope(
    template,
    { canonicalDestination, mode: "new", occupancy: "missing-or-empty" },
    plan,
  ).pipe(
    Effect.map(({ scope, evidence }) => {
      if (evidence === undefined) throw new Error("A new project has no source evidence.");
      return { scope, evidence };
    }),
  );

const contextFor = (plan: Awaited<ReturnType<typeof remote>>["plan"]) => ({
  template: { id: "demo", version: "1.0.0", title: "Demo" },
  files: plan.outputs.map(({ path, action }) => ({ path, action })),
});

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("binds remote consent to the source, destination and rendered plan, and evidence to raw admitted files", async () => {
  const { template, destination, plan } = await remote("starter");
  const result = await Effect.runPromise(newProjectConsent(template, destination, plan));
  expect(result.scope).toEqual({
    source: {
      provenance: ["remote"],
      locator: "https://example.test/template.git",
      revision: "0".repeat(40),
      runnableDigest: template.runnableDigest,
    },
    target: { canonicalDestination: destination, mode: "new", occupancy: "missing-or-empty" },
    actions: { steps: [{ kind: "files" }], environments: [], hostExposures: [] },
    authority: {
      kind: "resolved",
      fingerprint: "a6905fea84423914f2cf499c63c32d11b74f1971e1b5a8a810e1eb489bdb2286",
    },
  });
  expect(result.evidence).toEqual({
    kind: "files-only-source",
    provenance: "git",
    locator: "https://example.test/template.git",
    revision: "0".repeat(40),
    runnableDigest: template.runnableDigest,
    sourceFilesDigest: "3c10604a8adcad142b0f0f9eedcd1297a041a9683f0c2db212a37a59fff7cf38",
    mode: "new",
  });
});

test("names the template subdirectory in the consent and trust locator", async () => {
  const { template, destination, plan } = await remote("starter");
  const withSubdir = { ...template, provenance: { ...template.provenance, subdir: "starter" } };
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(withSubdir, destination, plan));
  expect(scope.source.locator).toBe("https://example.test/template.git#starter");
  expect(evidence.locator).toBe("https://example.test/template.git#starter");
});

test.each([
  ["a message", (plan: Plan) => ({ ...plan, messages: ["Run npm install"] })],
  ["a Landofile fragment", (plan: Plan) => ({ ...plan, fragments: [{ path: ".lando/demo.yml" }] })],
  ["a child template", (plan: Plan) => ({ ...plan, children: new Map([["child", {}]]) })],
  ["a second step", (plan: Plan) => ({ ...plan, steps: [...plan.steps, { kind: "message", active: true }] })],
  ["an inactive files step", (plan: Plan) => ({ ...plan, steps: [{ kind: "files", active: false }] })],
  ["a dropped file", (plan: Plan) => ({ ...plan, outputs: plan.outputs.slice(1) })],
  ["a dropped raw source digest", (plan: Plan) => ({ ...plan, sourceFiles: plan.sourceFiles.slice(1) })],
  [
    "a duplicate raw source digest",
    (plan: Plan) => ({ ...plan, sourceFiles: [...plan.sourceFiles, ...plan.sourceFiles.slice(0, 1)] }),
  ],
  [
    "an extra raw source digest",
    (plan: Plan) => ({
      ...plan,
      sourceFiles: [
        ...plan.sourceFiles,
        ...plan.sourceFiles.slice(0, 1).map((file) => ({ ...file, path: "extra.txt" })),
      ],
    }),
  ],
  [
    "a mismatched raw source action",
    (plan: Plan) => ({
      ...plan,
      sourceFiles: plan.sourceFiles.map(
        (file, index): TemplateSourceFileDigest =>
          index === 0 ? { ...file, action: file.action === "render" ? "copy" : "render" } : file,
      ),
    }),
  ],
  [
    "an executable mode",
    (plan: Plan) => ({ ...plan, outputs: plan.outputs.map((output) => ({ ...output, mode: 0o755 })) }),
  ],
  [
    "a secret file",
    (plan: Plan) => ({
      ...plan,
      outputs: plan.outputs.map((output) => ({ ...output, secret: true as const })),
    }),
  ],
  [
    "a merged file",
    (plan: Plan) => ({
      ...plan,
      outputs: plan.outputs.map((output) => ({ ...output, action: "merge" as const })),
    }),
  ],
  [
    "a Landofile output",
    (plan: Plan) => ({
      ...plan,
      outputs: plan.outputs.map((output) => ({ ...output, landoOrigin: "minimal" as const })),
    }),
  ],
] as const)("refuses consent for a remote plan with %s", async (_label, change) => {
  const { template, destination, plan } = await remote();
  const result = await Effect.runPromise(
    Effect.result(newProjectConsent(template, destination, change(plan))),
  );
  expect(Result.getOrThrow(Result.flip(result))).toMatchObject({ _tag: "TemplatePolicyError" });
});

type Plan = Awaited<ReturnType<typeof remote>>["plan"];

test("summarizes approval without reading saved approvals", async () => {
  const local: LoadedTemplate = {
    kind: "local",
    root: join(tmpdir(), "starter"),
    source: Result.getOrThrow(
      compileTemplateSource("id: starter\ntitle: Starter\ndescription: Local\nversion: 1.0.0\n", false),
    ),
    parent: undefined,
    children: new Map(),
  };
  expect(approvalSummary(local, undefined)).toEqual({ requirement: "exempt", trustReasons: [], items: [] });

  const { template, destination, plan } = await remote();
  const consent = { requirement: "consent", trustReasons: [], items: [{ kind: "files" }] } as const;
  expect(approvalSummary(template, undefined)).toEqual(consent);
  const { scope } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  expect(approvalSummary(template, scope)).toEqual(consent);
});

const dyingStateStore = (opened: string[]) =>
  StateStore.of({
    open: (spec) =>
      Effect.sync(() => {
        opened.push(spec.key);
      }).pipe(Effect.andThen(Effect.die(new Error("The receipt store must not be opened.")))),
    withLock: () => Effect.die(new Error("The receipt store must not be opened.")),
  });

test("an exact plan digest approves without opening the receipt store or prompting", async () => {
  const { template, destination, plan } = await remote();
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const digest = `v1:${"a".repeat(64)}`;
  const opened: string[] = [];
  const result = await runAuthorize(
    authorize(
      { kind: "required", scope, evidence },
      { yes: false, trust: false, noPrompt: true, approve: digest, planDigest: digest },
      contextFor(plan),
    ),
    { stateStore: dyingStateStore(opened) },
  );
  expect(Result.getOrThrow(result)).toBe("approved");
  expect(opened).toEqual([]);
});

test("a mismatched plan digest fails plan-changed even with --yes and a matching receipt", async () => {
  const { template, destination, plan } = await remote();
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const store = makeTestStateStore();
  await Effect.runPromise(
    grantTemplateConsent(evidence).pipe(Effect.provideService(StateStore, store.service)),
  );
  let opened = 0;
  const watched: StateStoreShape = {
    ...store.service,
    open: (spec) => {
      opened += 1;
      return store.service.open(spec);
    },
  };
  const expected = `v1:${"a".repeat(64)}`;
  const supplied = `v1:${"b".repeat(64)}`;
  const id = await Effect.runPromise(
    grantTemplateConsent(evidence).pipe(Effect.provideService(StateStore, store.service)),
  );
  expect(id).toBe(false);
  const result = await runAuthorize(
    authorize(
      { kind: "required", scope, evidence },
      { yes: true, trust: false, noPrompt: false, approve: supplied, planDigest: expected },
      contextFor(plan),
    ),
    { stateStore: watched },
  );
  const failure = Result.getOrThrow(Result.flip(result));
  expect(failure).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason: "plan-changed",
    trustReasons: [],
  });
  expect(JSON.stringify(failure)).not.toContain(expected);
  expect(JSON.stringify(failure)).not.toContain(supplied);
  expect(opened).toBe(0);
});

test("--approve on an exempt plan says no approval is needed instead of pointing at a digest", async () => {
  const digest = `v1:${"c".repeat(64)}`;
  const opened: string[] = [];
  const result = await runAuthorize(
    authorize(
      { kind: "exempt" },
      { yes: true, trust: false, noPrompt: true, approve: digest },
      { template: { id: "demo", version: "1.0.0", title: "Demo" }, files: [] },
    ),
    { stateStore: dyingStateStore(opened) },
  );
  expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason: "approve-not-needed",
    trustReasons: [],
  });
  expect(opened).toEqual([]);
});

test("an MCP caller requires an exact digest and never reads receipts or honors yes", async () => {
  const { template, destination, plan } = await remote();
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const opened: string[] = [];
  const approveWith = (options: Parameters<typeof authorize>[1]) =>
    runAuthorize(authorize({ kind: "required", scope, evidence }, options, contextFor(plan)), {
      stateStore: dyingStateStore(opened),
    });
  const digest = `v1:${"a".repeat(64)}`;

  const missing = Schema.decodeUnknownSync(TemplateConsentRequiredError)(
    Result.getOrThrow(
      Result.flip(await approveWith({ yes: true, trust: false, noPrompt: false, caller: "mcp" })),
    ),
  );
  expect(missing.reason).toBe("consent-required");
  expect(missing.remediation).toContain("meta:templates:validate");
  expect(missing.remediation).toContain("flags.approve");

  const mismatched = Result.getOrThrow(
    Result.flip(
      await approveWith({
        yes: true,
        trust: false,
        noPrompt: true,
        caller: "mcp",
        approve: `v1:${"b".repeat(64)}`,
        planDigest: digest,
      }),
    ),
  );
  expect(mismatched).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason: "plan-changed",
  });

  for (const options of [
    { yes: true, trust: false, noPrompt: true, caller: "mcp" as const },
    { yes: false, trust: false, noPrompt: true, caller: "mcp" as const, approve: digest },
  ]) {
    const exempt = Schema.decodeUnknownSync(TemplateConsentRequiredError)(
      Result.getOrThrow(
        Result.flip(
          await runAuthorize(authorize({ kind: "exempt" }, options, contextFor(plan)), {
            stateStore: dyingStateStore(opened),
          }),
        ),
      ),
    );
    expect(exempt.reason).toBe("caller-not-authorized");
    expect(exempt.remediation).toContain("preview");
    expect(exempt.remediation).toContain("lando create");
  }

  const approved = await approveWith({
    yes: false,
    trust: false,
    noPrompt: false,
    caller: "mcp",
    approve: digest,
    planDigest: digest,
  });
  expect(Result.getOrThrow(approved)).toBe("approved");
  expect(opened).toEqual([]);
});

test("--approve on a trust-required plan reports trust-required with its reasons", async () => {
  const { template, destination, plan } = await remote();
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const existing = {
    ...scope,
    target: { ...scope.target, mode: "add" as const, occupancy: "populated" as const },
  };
  const opened: string[] = [];
  const result = await runAuthorize(
    authorize(
      { kind: "required", scope: existing, evidence },
      { yes: true, trust: false, noPrompt: true, approve: `v1:${"d".repeat(64)}` },
      contextFor(plan),
    ),
    { stateStore: dyingStateStore(opened) },
  );
  expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason: "trust-required",
    trustReasons: ["existing-project"],
  });
  expect(opened).toEqual([]);
});

test("a saved source receipt covers another destination and changed answers but not source changes", async () => {
  const { template, destination, plan } = await remote();
  const first = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const store = makeTestStateStore();
  await Effect.runPromise(
    grantTemplateConsent(first.evidence).pipe(Effect.provideService(StateStore, store.service)),
  );
  const otherDestination = join(destination, "..", "other-site");
  const otherPlan = await Effect.runPromise(planRemote(template, otherDestination));
  const other = await Effect.runPromise(newProjectConsent(template, otherDestination, otherPlan));
  expect(other.evidence).toEqual(first.evidence);
  expect(other.scope.target.canonicalDestination).not.toBe(first.scope.target.canonicalDestination);
  const stored = await runAuthorize(
    authorize(
      { kind: "required", scope: other.scope, evidence: other.evidence },
      { yes: false, trust: false, noPrompt: true },
      contextFor(otherPlan),
    ),
    { stateStore: store.service },
  );
  expect(Result.getOrThrow(stored)).toBe("stored");

  const changed = await remote();
  await Bun.write(join(changed.project, "files", "README.md.tmpl"), "# {{  destination.name  }}\n");
  const changedTemplate = await Effect.runPromise(admitRemote(changed.directory));
  const changedPlan = await Effect.runPromise(planRemote(changedTemplate, changed.destination));
  const changedConsent = await Effect.runPromise(
    newProjectConsent(changedTemplate, changed.destination, changedPlan),
  );
  expect(changedConsent.evidence.sourceFilesDigest).not.toBe(first.evidence.sourceFilesDigest);
  expect(changedConsent.scope.authority).toEqual(first.scope.authority);
  const refused = await runAuthorize(
    authorize(
      { kind: "required", scope: changedConsent.scope, evidence: changedConsent.evidence },
      { yes: false, trust: false, noPrompt: true },
      contextFor(changedPlan),
    ),
    { stateStore: store.service },
  );
  expect(Result.getOrThrow(Result.flip(refused))).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason: "consent-required",
  });
});

test("an occupied destination does not honor a source receipt even with matching evidence", async () => {
  const { template, destination, plan } = await remote();
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const store = makeTestStateStore();
  await Effect.runPromise(
    grantTemplateConsent(evidence).pipe(Effect.provideService(StateStore, store.service)),
  );
  const occupied = { ...scope, target: { ...scope.target, occupancy: "populated" as const } };
  const result = await runAuthorize(
    authorize(
      { kind: "required", scope: occupied, evidence },
      { yes: false, trust: false, noPrompt: true },
      contextFor(plan),
    ),
    { stateStore: store.service },
  );
  expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason: "trust-required",
    trustReasons: ["existing-project"],
  });
});

test("revoking a saved source receipt stops reuse", async () => {
  const { template, destination, plan } = await remote();
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const store = makeTestStateStore();
  await Effect.runPromise(
    grantTemplateConsent(evidence).pipe(Effect.provideService(StateStore, store.service)),
  );
  const receipts = await Effect.runPromise(
    listTemplateConsents().pipe(Effect.provideService(StateStore, store.service)),
  );
  const [receipt] = receipts;
  if (receipt === undefined) throw new Error("Expected a saved receipt");
  expect(
    await Effect.runPromise(
      revokeTemplateConsent(receipt.id).pipe(Effect.provideService(StateStore, store.service)),
    ),
  ).toMatchObject({
    status: "revoked",
  });
  const result = await runAuthorize(
    authorize(
      { kind: "required", scope, evidence },
      { yes: false, trust: false, noPrompt: true },
      contextFor(plan),
    ),
    { stateStore: store.service },
  );
  expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason: "consent-required",
  });
});

test.each([
  ["revision", (evidence: TemplateConsentEvidence) => ({ ...evidence, revision: "1".repeat(40) })],
  ["provenance", (evidence: TemplateConsentEvidence) => ({ ...evidence, provenance: "index" as const })],
  [
    "subdirectory locator",
    (evidence: TemplateConsentEvidence) => ({ ...evidence, locator: `${evidence.locator}#starter` }),
  ],
  [
    "runnable digest",
    (evidence: TemplateConsentEvidence) => ({ ...evidence, runnableDigest: "d".repeat(64) }),
  ],
  [
    "raw source files digest",
    (evidence: TemplateConsentEvidence) => ({ ...evidence, sourceFilesDigest: "e".repeat(64) }),
  ],
] as const)("a saved source receipt does not cover changed %s", async (_label, change) => {
  const { template, destination, plan } = await remote();
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const store = makeTestStateStore();
  await Effect.runPromise(
    grantTemplateConsent(evidence).pipe(Effect.provideService(StateStore, store.service)),
  );
  const result = await runAuthorize(
    authorize(
      { kind: "required", scope, evidence: change(evidence) },
      { yes: false, trust: false, noPrompt: true },
      contextFor(plan),
    ),
    { stateStore: store.service },
  );
  expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason: "consent-required",
  });
});

test("--yes stays one-time and never reads the receipt store", async () => {
  const { template, destination, plan } = await remote();
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const opened: string[] = [];
  const result = await runAuthorize(
    authorize(
      { kind: "required", scope, evidence },
      { yes: true, trust: false, noPrompt: true },
      contextFor(plan),
    ),
    { stateStore: dyingStateStore(opened) },
  );
  expect(Result.getOrThrow(result)).toBe("yes");
  expect(opened).toEqual([]);
});

test.each([
  ["once", "review", false],
  ["trust", "trust", true],
] as const)("the terminal %s choice reports %s and saves=%s", async (choice, expected, saves) => {
  const { template, destination, plan } = await remote();
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const store = makeTestStateStore();
  const seen: SelectSpec[] = [];
  const io = createBufferedRendererIO({ terminalColumns: 40 });
  const result = await runAuthorize(
    authorize(
      { kind: "required", scope, evidence },
      { yes: false, trust: false, noPrompt: false },
      contextFor(plan),
    ),
    {
      interaction: interactive(selectChoice(choice, seen)),
      stateStore: store.service,
      io,
    },
  );
  expect(Result.getOrThrow(result)).toBe(expected);
  const [prompt] = seen;
  if (prompt === undefined) throw new Error("Expected a consent selection");
  expect(prompt).toMatchObject({
    name: "consent",
    default: "cancel",
    choices: [
      { value: "cancel", label: "Cancel" },
      { value: "once", label: "Approve once" },
      { value: "trust", label: "Approve and trust this revision" },
    ],
  });
  expect(prompt.message).not.toContain("README.md");
  expect(prompt.message).not.toContain("icon.bin");
  expect(io.stderr()).toContain("Template approval");
  expect(io.stderr()).toContain("Demo (demo@1.0.0)");
  expect(io.stderr()).toContain(
    "https://example.test/template.git at 0000000000000000000000000000000000000000",
  );
  expect(io.stderr()).toContain(destination);
  expect(io.stderr()).toContain("README.md (rendered)");
  expect(io.stderr()).toContain("icon.bin");
  expect(io.stdout()).toBe("");
  const receipts = await Effect.runPromise(
    listTemplateConsents().pipe(Effect.provideService(StateStore, store.service)),
  );
  expect(receipts).toHaveLength(saves ? 1 : 0);
  if (saves) {
    const [receipt] = receipts;
    if (receipt === undefined) throw new Error("Expected a saved receipt");
    expect(templateConsentMatches(receipt, evidence)).toBe(true);
  }
});

test.each([
  ["cancel", "declined", "declined"],
  ["declined", "declined", "declined"],
  ["unavailable", "unavailable", "unavailable"],
] as const)("a %s terminal result never grants or saves", async (kind, reason) => {
  const { template, destination, plan } = await remote();
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const store = makeTestStateStore();
  const seen: SelectSpec[] = [];
  const failSelect = (
    error: InteractionCancelledError | InteractionUnavailableError,
  ): Pick<InteractionServiceShape, "select"> => ({
    select: <A extends string | number | boolean>(spec: SelectSpec<A>) =>
      Effect.sync(() => {
        seen.push(spec as SelectSpec);
      }).pipe(Effect.andThen(Effect.fail(error))),
  });
  const select =
    kind === "cancel"
      ? selectChoice("cancel", seen)
      : kind === "declined"
        ? failSelect(new InteractionCancelledError({ message: "Cancelled.", remediation: "Run again." }))
        : failSelect(new InteractionUnavailableError({ message: "Unavailable.", remediation: "Run again." }));
  const io = createBufferedRendererIO();
  const result = await runAuthorize(
    authorize(
      { kind: "required", scope, evidence },
      { yes: false, trust: false, noPrompt: false },
      contextFor(plan),
    ),
    { interaction: interactive(select), stateStore: store.service, io },
  );
  expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason,
  });
  expect(io.stderr()).toContain("Template approval");
  const receipts = await Effect.runPromise(
    listTemplateConsents().pipe(Effect.provideService(StateStore, store.service)),
  );
  expect(receipts).toEqual([]);
});

test("a non-interactive run summarizes nothing, never prompts, and grants nothing", async () => {
  const { template, destination, plan } = await remote();
  const { scope, evidence } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const store = makeTestStateStore();
  const io = createBufferedRendererIO();
  const result = await runAuthorize(
    authorize(
      { kind: "required", scope, evidence },
      { yes: false, trust: false, noPrompt: true },
      contextFor(plan),
    ),
    { interaction: interactive(), stateStore: store.service, io },
  );
  expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason: "consent-required",
  });
  expect(io.stderr()).toBe("");
});

test("renders the bounded summary and file cap at 40 columns", async () => {
  const { template, destination, plan } = await remote();
  const { scope } = await Effect.runPromise(newProjectConsent(template, destination, plan));
  const files = Array.from({ length: 12 }, (_, index) => ({
    path: `file-${String(index).padStart(2, "0")}.txt`,
    action: index % 2 === 0 ? "copy" : "render",
  }));
  const review = {
    template: { id: "demo", version: "1.0.0", title: "Demo" },
    scope: { ...scope, target: { ...scope.target, canonicalDestination: "/projects/site" } },
    files,
    trustReasons: ["existing-project"],
  };
  const plain = renderTemplateConsentReview({
    review,
    decorated: false,
    columns: 40,
    redact: (value) => value,
  });
  expect(plain).toContain("Files (12)");
  expect(plain).toContain("file-00.txt");
  expect(plain).toContain("file-09.txt (rendered)");
  expect(plain).not.toContain("file-10.txt");
  expect(plain).toContain("... and 2 more files");
  expect(plain).toContain("Trust reasons");
  expect(plain).toContain("existing-project");
  const decorated = renderTemplateConsentReview({
    review,
    decorated: true,
    columns: 40,
    redact: (value) => value,
  });
  const plainText = stripAnsi(decorated);
  expect(plainText).toContain("... and 2 more files");
  expect(plainText).not.toContain("file-10.txt");
  expect(plainText.split("\n").every((line) => Bun.stringWidth(line) <= 40)).toBe(true);
});
