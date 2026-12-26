import { describe, expect, test } from "bun:test";
import {
  type TemplateConsentScope,
  type TemplateTrustReason,
  decideTemplateConsent,
  templateConsentCovers,
} from "../../src/templates/consent-policy";

const base: TemplateConsentScope = {
  source: {
    provenance: ["remote"],
    locator: "github:example/template",
    revision: "commit-a",
    runnableDigest: "a".repeat(64),
  },
  target: { canonicalDestination: "/projects/new", mode: "new", occupancy: "missing-or-empty" },
  authority: { kind: "resolved", fingerprint: "action-fingerprint-a" },
  actions: {
    steps: [
      { kind: "run", environment: "node", invocation: { kind: "script", display: "scripts/setup.sh" } },
    ],
    environments: [{ name: "node", serviceType: "node:22", sshAgent: false }],
    hostExposures: [],
  },
};

const bindingFor = ({ source, target, authority, actions }: TemplateConsentScope) => {
  if (authority.kind !== "resolved") throw new Error("expected resolved authority");
  return { source, target, actionFingerprint: authority.fingerprint, hostExposures: actions.hostExposures };
};

const withSteps = (...steps: TemplateConsentScope["actions"]["steps"]): TemplateConsentScope => ({
  ...base,
  actions: { ...base.actions, steps },
});

const reasonCases: Array<[string, TemplateConsentScope, TemplateTrustReason]> = [
  ["add mode", { ...base, target: { ...base.target, mode: "add" } }, "existing-project"],
  [
    "populated destination",
    { ...base, target: { ...base.target, occupancy: "populated" } },
    "existing-project",
  ],
  ["exec", withSteps({ kind: "exec", service: "app", command: "install" }), "app-step"],
  ["task", withSteps({ kind: "task", name: "build", arguments: [] }), "app-step"],
  [
    "SSH agent",
    {
      ...base,
      actions: { ...base.actions, environments: [{ name: "node", serviceType: "node:22", sshAgent: true }] },
    },
    "ssh-agent",
  ],
  [
    "plugin step",
    withSteps({ kind: "uses", plugin: "demo", step: "publish", description: "Publish" }),
    "plugin-code",
  ],
  [
    "plugin command",
    withSteps({
      kind: "command",
      arguments: [],
      command: { kind: "plugin", plugin: "demo", id: "demo:action" },
    }),
    "plugin-code",
  ],
  [
    "destroy",
    withSteps({ kind: "command", arguments: [], command: { kind: "builtin", id: "app:destroy" } }),
    "privileged-command",
  ],
  [
    "pull",
    withSteps({ kind: "command", arguments: [], command: { kind: "builtin", id: "app:pull" } }),
    "privileged-command",
  ],
  [
    "host exposure",
    { ...base, actions: { ...base.actions, hostExposures: ["mount /outside"] } },
    "host-exposure",
  ],
];

describe("template consent decisions", () => {
  test("a remote plan needs approval and the prompt defaults to no", () => {
    expect(decideTemplateConsent(base)).toEqual({
      kind: "deny",
      reason: "consent-required",
      trustReasons: [],
    });
    expect(decideTemplateConsent(base, { canPrompt: true })).toEqual({
      kind: "prompt",
      defaultAnswer: false,
      binding: bindingFor(base),
      actions: base.actions,
      trustReasons: [],
    });
  });

  test.each(reasonCases)("%s requires trust despite unattended yes", (_name, scope, reason) => {
    expect(decideTemplateConsent(scope, { request: { kind: "yes" } })).toEqual({
      kind: "deny",
      reason: "trust-required",
      trustReasons: [reason],
    });
    expect(decideTemplateConsent(scope, { request: { kind: "trust" } })).toEqual({
      kind: "allow",
      via: "trust",
      grant: bindingFor(scope),
      trustReasons: [reason],
    });
  });

  test("a prompt retains the source, commands, environments and exposure, with ordered unique reasons", () => {
    const scope: TemplateConsentScope = {
      ...base,
      target: { ...base.target, mode: "add", occupancy: "populated" },
      actions: {
        steps: [
          ...base.actions.steps,
          { kind: "exec", service: "app", command: "echo ok" },
          { kind: "task", name: "build", arguments: ["--release"] },
          { kind: "uses", plugin: "demo", step: "one", description: "Deploy files" },
          { kind: "command", arguments: [], command: { kind: "builtin", id: "app:pull" } },
          { kind: "command", arguments: [], command: { kind: "builtin", id: "app:destroy" } },
        ],
        environments: [{ name: "node", serviceType: "node:22", sshAgent: true }],
        hostExposures: ["mount /outside", "device /dev/test"],
      },
    };
    expect(decideTemplateConsent(scope, { canPrompt: true })).toEqual({
      kind: "prompt",
      defaultAnswer: false,
      binding: bindingFor(scope),
      actions: scope.actions,
      trustReasons: [
        "existing-project",
        "app-step",
        "ssh-agent",
        "plugin-code",
        "privileged-command",
        "host-exposure",
      ],
    });
  });

  test("a plugin replacement for a privileged command reports both reasons", () => {
    const scope = withSteps({
      kind: "command",
      arguments: [],
      command: { kind: "plugin", plugin: "demo", id: "app:pull" },
    });
    expect(decideTemplateConsent(scope, { canPrompt: true })).toMatchObject({
      kind: "prompt",
      trustReasons: ["plugin-code", "privileged-command"],
    });
  });

  test("yes covers one low-risk run and does not create a grant", () => {
    expect(decideTemplateConsent(base, { request: { kind: "yes" } })).toEqual({
      kind: "allow",
      via: "yes",
      trustReasons: [],
    });
    expect(decideTemplateConsent(base)).toMatchObject({ kind: "deny", reason: "consent-required" });
  });

  test("approve once reviews without a grant, approve and trust persists, and decline stops the run", () => {
    const prompt = decideTemplateConsent(base, { canPrompt: true });
    if (prompt.kind !== "prompt") throw new Error("expected prompt");
    const once = decideTemplateConsent(base, {
      request: { kind: "review", binding: prompt.binding, accepted: true, remember: false },
    });
    expect(once).toEqual({ kind: "allow", via: "review", trustReasons: [] });
    expect("grant" in once).toBe(false);
    const saved = decideTemplateConsent(base, {
      request: { kind: "review", binding: prompt.binding, accepted: true, remember: true },
    });
    expect(saved).toEqual({
      kind: "allow",
      via: "trust",
      grant: bindingFor(base),
      trustReasons: [],
    });
    if (saved.kind !== "allow" || saved.via !== "trust") throw new Error("expected grant");
    expect(decideTemplateConsent(base, { stored: [saved.grant] })).toEqual({
      kind: "allow",
      via: "stored",
      trustReasons: [],
    });
    expect(
      decideTemplateConsent(base, {
        request: { kind: "review", binding: prompt.binding, accepted: false, remember: false },
      }),
    ).toEqual({
      kind: "deny",
      reason: "declined",
      trustReasons: [],
    });
  });

  test("review can grant a risky plan after ordinary yes cannot", () => {
    const scope: TemplateConsentScope = {
      ...base,
      actions: { ...base.actions, hostExposures: ["mount /outside"] },
    };
    const prompt = decideTemplateConsent(scope, { canPrompt: true, request: { kind: "yes" } });
    if (prompt.kind !== "prompt") throw new Error("expected prompt");
    const approved = decideTemplateConsent(scope, {
      request: { kind: "review", binding: prompt.binding, accepted: true, remember: true },
    });
    expect(approved).toEqual({
      kind: "allow",
      via: "trust",
      grant: bindingFor(scope),
      trustReasons: ["host-exposure"],
    });
    if (approved.kind !== "allow" || approved.via !== "trust") throw new Error("expected grant");
    expect(decideTemplateConsent(scope, { stored: [approved.grant] })).toEqual({
      kind: "allow",
      via: "stored",
      trustReasons: ["host-exposure"],
    });
  });

  const changes: Array<[string, TemplateConsentScope]> = [
    ["digest", { ...base, source: { ...base.source, runnableDigest: "b".repeat(64) } }],
    ["revision", { ...base, source: { ...base.source, revision: "commit-b" } }],
    ["locator", { ...base, source: { ...base.source, locator: "github:other/template" } }],
    ["provenance", { ...base, source: { ...base.source, provenance: ["remote", "untrusted-plugin"] } }],
    ["destination", { ...base, target: { ...base.target, canonicalDestination: "/projects/other" } }],
    ["mode", { ...base, target: { ...base.target, mode: "add" } }],
    ["occupancy", { ...base, target: { ...base.target, occupancy: "populated" } }],
  ];
  test.each(changes)("%s invalidates a stored grant and a pending review", (_name, changed) => {
    expect(decideTemplateConsent(changed, { stored: [bindingFor(base)] }).kind).toBe("deny");
    expect(
      decideTemplateConsent(changed, {
        request: { kind: "review", binding: bindingFor(base), accepted: true, remember: false },
      }),
    ).toMatchObject({
      kind: "deny",
      reason: "review-changed",
    });
  });

  test.each(["bundled", "local", "trusted-plugin"] as const)("%s source is exempt", (provenance) => {
    const scope: TemplateConsentScope = { ...base, source: { ...base.source, provenance: [provenance] } };
    expect(decideTemplateConsent(scope)).toEqual({ kind: "allow", via: "exempt", trustReasons: [] });
    const exposed: TemplateConsentScope = {
      ...scope,
      actions: { ...scope.actions, hostExposures: ["mount /outside"] },
    };
    expect(decideTemplateConsent(exposed, { request: { kind: "yes" } })).toMatchObject({
      kind: "deny",
      reason: "trust-required",
      trustReasons: ["host-exposure"],
    });
  });

  test("an untrusted composed source prevents exemption", () => {
    const scope: TemplateConsentScope = {
      ...base,
      source: { ...base.source, provenance: ["bundled", "remote"] },
    };
    expect(decideTemplateConsent(scope)).toMatchObject({ kind: "deny", reason: "consent-required" });
  });

  test("consent projects only the closed summary fields", () => {
    const invocation = {
      kind: "script",
      display: "scripts/setup.sh",
      sentinel: "extra fixture data",
    } as const;
    const extended = withSteps({ kind: "run", environment: "node", invocation });
    expect(decideTemplateConsent(extended, { canPrompt: true })).toEqual({
      kind: "prompt",
      defaultAnswer: false,
      binding: bindingFor(base),
      actions: base.actions,
      trustReasons: [],
    });
    const trusted = decideTemplateConsent(extended, { request: { kind: "trust" } });
    if (trusted.kind !== "allow" || trusted.via !== "trust") throw new Error("expected grant");
    expect(trusted.grant).toEqual(bindingFor(base));
    expect(decideTemplateConsent(extended, { stored: [trusted.grant] })).toMatchObject({ via: "stored" });
  });

  test("display-only wording changes preserve a pending review and a stored grant", () => {
    const displayChanged = withSteps({
      kind: "run",
      environment: "node",
      invocation: { kind: "script", display: "Setup script (scripts/setup.sh)" },
    });
    const binding = bindingFor(base);
    expect(decideTemplateConsent(displayChanged, { stored: [binding] })).toMatchObject({ via: "stored" });
    expect(
      decideTemplateConsent(displayChanged, {
        request: { kind: "review", binding, accepted: true, remember: false },
      }),
    ).toMatchObject({ via: "review" });
  });

  test.each([
    ["argument", withSteps({ kind: "task", name: "build", arguments: ["<redacted>"] })],
    [
      "host exposure",
      { ...base, actions: { ...base.actions, hostExposures: ["bind mount outside project"] } },
    ],
    [
      "environment",
      {
        ...base,
        actions: {
          ...base.actions,
          environments: [{ name: "node", serviceType: "node:22", sshAgent: false }],
        },
      },
    ],
  ] satisfies Array<[string, TemplateConsentScope]>)(
    "a changed %s fingerprint invalidates approval even when the preview is identical",
    (_name, scope) => {
      const binding = bindingFor(scope);
      const changed: TemplateConsentScope = {
        ...scope,
        authority: { kind: "resolved", fingerprint: "action-fingerprint-b" },
      };
      expect(decideTemplateConsent(changed, { canPrompt: true, stored: [binding] })).toMatchObject({
        kind: "prompt",
        binding: bindingFor(changed),
        actions: scope.actions,
      });
      expect(
        decideTemplateConsent(changed, {
          request: { kind: "review", binding, accepted: true, remember: false },
        }),
      ).toMatchObject({ kind: "deny", reason: "review-changed" });
    },
  );

  test.each(["remote", "bundled"] as const)(
    "unresolved %s authority requires one-time explicit trust",
    (origin) => {
      const scope: TemplateConsentScope = {
        ...base,
        source: { ...base.source, provenance: [origin] },
        authority: { kind: "unresolved" },
      };
      const binding = bindingFor({ ...base, source: scope.source });
      const denied = { kind: "deny", reason: "authority-unresolved", trustReasons: [] } as const;
      expect(decideTemplateConsent(scope, { canPrompt: true, stored: [binding] })).toEqual(denied);
      expect(decideTemplateConsent(scope, { request: { kind: "yes" } })).toEqual(denied);
      expect(
        decideTemplateConsent(scope, {
          request: { kind: "review", binding, accepted: true, remember: false },
        }),
      ).toEqual(denied);
      expect(decideTemplateConsent(scope, { request: { kind: "trust" } })).toEqual({
        kind: "allow",
        via: "trust-once",
        trustReasons: [],
      });
    },
  );

  test("grant binding and prompt display are snapshots", () => {
    const provenance: ["remote", ..."untrusted-plugin"[]] = ["remote"];
    const mutable = { ...structuredClone(base), source: { ...base.source, provenance } };
    const granted = decideTemplateConsent(mutable, { request: { kind: "trust" } });
    const prompt = decideTemplateConsent(mutable, { canPrompt: true });
    if (granted.kind !== "allow" || granted.via !== "trust" || prompt.kind !== "prompt")
      throw new Error("expected snapshots");
    provenance.push("untrusted-plugin");
    (mutable.actions.hostExposures as string[]).push("mount /outside");
    expect(granted.grant).toEqual(bindingFor(base));
    expect(prompt.binding).toEqual(bindingFor(base));
    expect(prompt.actions).toEqual(base.actions);
  });
});

const filesOnlyActions: TemplateConsentScope["actions"] = {
  steps: [{ kind: "files" }],
  environments: [],
  hostExposures: [],
};

test("files-only source trust does not confer project host authority", () => {
  const files: TemplateConsentScope = { ...base, actions: filesOnlyActions };
  const decision = decideTemplateConsent(files, { hasFilesOnlyReceipt: true });
  expect(decision).toMatchObject({ kind: "allow", via: "stored" });
  expect(templateConsentCovers(decision, files)).toBe(false);
  const withExposure: TemplateConsentScope = {
    ...files,
    actions: { ...files.actions, hostExposures: ["fixture-exposure"] },
  };
  expect(decideTemplateConsent(withExposure, { hasFilesOnlyReceipt: true })).toMatchObject({
    kind: "deny",
  });
  expect(decideTemplateConsent(base, { hasFilesOnlyReceipt: true })).toMatchObject({ kind: "deny" });
  expect(
    decideTemplateConsent(
      { ...files, target: { ...files.target, occupancy: "populated" } },
      { hasFilesOnlyReceipt: true },
    ),
  ).toMatchObject({ kind: "deny", trustReasons: ["existing-project"] });
});

test.each([
  ["a message without files", { ...filesOnlyActions, steps: [{ kind: "message" }] }],
  [
    "a message alongside files",
    { ...filesOnlyActions, steps: [...filesOnlyActions.steps, { kind: "message" }] },
  ],
  ["an environment without SSH forwarding", { ...filesOnlyActions, environments: base.actions.environments }],
] satisfies Array<[string, TemplateConsentScope["actions"]]>)(
  "a files-only receipt cannot approve %s",
  (_label, actions) => {
    const scope = { ...base, actions };
    expect(decideTemplateConsent(scope, { hasFilesOnlyReceipt: true })).toEqual({
      kind: "deny",
      reason: "consent-required",
      trustReasons: [],
    });
    expect(decideTemplateConsent(scope, { hasFilesOnlyReceipt: true, canPrompt: true })).toEqual({
      kind: "prompt",
      defaultAnswer: false,
      binding: bindingFor(scope),
      actions,
      trustReasons: [],
    });
  },
);
