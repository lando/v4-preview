import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grantTemplateConsent } from "@lando/engine/templates/consent-receipts";
import { compileTemplateSource } from "@lando/scaffold/template";
import { sha256Hex } from "@lando/sdk/digest";
import { InteractionService, StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Result } from "effect";
import {
  approvalSummary,
  authorize,
  remoteConsentScope,
  templateActionFingerprint,
} from "../../src/cli/templates/consent.ts";
import type { LoadedTemplate } from "../../src/cli/templates/files.ts";
import { makeInteractionService } from "../../src/interaction/service.ts";
import { admitRemote, planRemote } from "./fixtures/remote-plan.ts";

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
  await Bun.write(join(project, "files", "README.md.tmpl"), "# {{ destination.name }}\n");
  await Bun.write(join(project, "files", "icon.bin"), new Uint8Array([0, 255]));
  const template = await Effect.runPromise(admitRemote(directory, subdir));
  const destination = join(directory, "site");
  const plan = await Effect.runPromise(planRemote(template, destination));
  return { template, destination, plan };
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("binds remote consent to the source revision, the destination, and the planned file bytes", async () => {
  const { template, destination, plan } = await remote("starter");
  const scope = await Effect.runPromise(remoteConsentScope(template, destination, plan));
  expect(scope).toEqual({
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
      fingerprint: templateActionFingerprint([
        { path: "README.md", rendered: true, digest: sha256Hex("# site\n"), byteLength: 7 },
        {
          path: "icon.bin",
          rendered: false,
          digest: sha256Hex(new Uint8Array([0, 255])),
          byteLength: 2,
        },
      ]),
    },
  });
});

test("names the template subdirectory in the consent locator", async () => {
  const { template, destination, plan } = await remote("starter");
  const withSubdir = { ...template, provenance: { ...template.provenance, subdir: "starter" } };
  const scope = await Effect.runPromise(remoteConsentScope(withSubdir, destination, plan));
  expect(scope.source.locator).toBe("https://example.test/template.git#starter");
});

test.each([
  ["a message", (plan: Plan) => ({ ...plan, messages: ["Run npm install"] })],
  ["a Landofile fragment", (plan: Plan) => ({ ...plan, fragments: [{ path: ".lando/demo.yml" }] })],
  ["a child template", (plan: Plan) => ({ ...plan, children: new Map([["child", {}]]) })],
  ["a second step", (plan: Plan) => ({ ...plan, steps: [...plan.steps, { kind: "message", active: true }] })],
  ["an inactive files step", (plan: Plan) => ({ ...plan, steps: [{ kind: "files", active: false }] })],
  ["a dropped file", (plan: Plan) => ({ ...plan, outputs: plan.outputs.slice(1) })],
  [
    "an executable mode",
    (plan: Plan) => ({ ...plan, outputs: plan.outputs.map((output) => ({ ...output, mode: 0o755 })) }),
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
    Effect.result(remoteConsentScope(template, destination, change(plan))),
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
  const scope = await Effect.runPromise(remoteConsentScope(template, destination, plan));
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

const contextFor = (plan: Plan) => ({
  template: { id: "demo", version: "1.0.0", title: "Demo" },
  files: plan.outputs.map(({ path, action }) => ({ path, action })),
});

test("an exact plan digest approves without opening the receipt store or prompting", async () => {
  const { template, destination, plan } = await remote();
  const scope = await Effect.runPromise(remoteConsentScope(template, destination, plan));
  const digest = `v1:${"a".repeat(64)}`;
  const opened: string[] = [];
  const result = await Effect.runPromise(
    Effect.result(
      authorize(
        { kind: "required", scope },
        { yes: false, trust: false, noPrompt: true, approve: digest, planDigest: digest },
        contextFor(plan),
      ).pipe(
        Effect.provideService(StateStore, dyingStateStore(opened)),
        Effect.provideService(InteractionService, makeInteractionService()),
      ),
    ),
  );
  expect(Result.getOrThrow(result)).toBe("approved");
  expect(opened).toEqual([]);
});

test("a mismatched plan digest fails plan-changed even with --yes and a matching receipt", async () => {
  const { template, destination, plan } = await remote();
  const scope = await Effect.runPromise(remoteConsentScope(template, destination, plan));
  if (scope.authority.kind !== "resolved") throw new Error("Expected a resolved remote consent scope.");
  const { service } = makeTestStateStore();
  await Effect.runPromise(
    grantTemplateConsent({
      source: scope.source,
      target: scope.target,
      actionFingerprint: scope.authority.fingerprint,
      hostExposures: scope.actions.hostExposures,
    }).pipe(Effect.provideService(StateStore, service)),
  );
  let opened = 0;
  const watched = {
    ...service,
    open: (spec: Parameters<typeof service.open>[0]) => {
      opened += 1;
      return service.open(spec);
    },
  };
  const expected = `v1:${"a".repeat(64)}`;
  const supplied = `v1:${"b".repeat(64)}`;
  const result = await Effect.runPromise(
    Effect.result(
      authorize(
        { kind: "required", scope },
        { yes: true, trust: false, noPrompt: false, approve: supplied, planDigest: expected },
        contextFor(plan),
      ).pipe(
        Effect.provideService(StateStore, watched),
        Effect.provideService(InteractionService, makeInteractionService()),
      ),
    ),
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
  const result = await Effect.runPromise(
    Effect.result(
      authorize(
        { kind: "exempt" },
        { yes: true, trust: false, noPrompt: true, approve: digest },
        { template: { id: "demo", version: "1.0.0", title: "Demo" }, files: [] },
      ).pipe(
        Effect.provideService(StateStore, dyingStateStore(opened)),
        Effect.provideService(InteractionService, makeInteractionService()),
      ),
    ),
  );
  expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason: "approve-not-needed",
    trustReasons: [],
  });
  expect(opened).toEqual([]);
});

test("--approve on a trust-required plan reports trust-required with its reasons", async () => {
  const { template, destination, plan } = await remote();
  const scope = await Effect.runPromise(remoteConsentScope(template, destination, plan));
  const existing = {
    ...scope,
    target: { ...scope.target, mode: "add" as const, occupancy: "populated" as const },
  };
  const opened: string[] = [];
  const result = await Effect.runPromise(
    Effect.result(
      authorize(
        { kind: "required", scope: existing },
        { yes: true, trust: false, noPrompt: true, approve: `v1:${"d".repeat(64)}` },
        contextFor(plan),
      ).pipe(
        Effect.provideService(StateStore, dyingStateStore(opened)),
        Effect.provideService(InteractionService, makeInteractionService()),
      ),
    ),
  );
  expect(Result.getOrThrow(Result.flip(result))).toMatchObject({
    _tag: "TemplateConsentRequiredError",
    reason: "trust-required",
    trustReasons: ["existing-project"],
  });
  expect(opened).toEqual([]);
});
