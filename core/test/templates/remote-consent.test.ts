import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileTemplateSource } from "@lando/scaffold/template";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect, Result } from "effect";
import {
  approvalSummary,
  remoteConsentScope,
  templateActionFingerprint,
} from "../../src/cli/templates/consent.ts";
import type { LoadedTemplate } from "../../src/cli/templates/files.ts";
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
