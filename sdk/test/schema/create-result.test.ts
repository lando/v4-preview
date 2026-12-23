import { describe, expect, test } from "bun:test";
import { CreateResult, TemplateDescription, TemplatePlanResult, getJsonSchema } from "@lando/sdk/schema";
import Ajv2020 from "ajv/dist/2020.js";
import { Result, Schema } from "effect";
import { ajvOptions } from "./landofile-parity-harness.ts";

const strict = { onExcessProperty: "error" } as const;
const decode = Schema.decodeUnknownResult(CreateResult);
const validate = new Ajv2020(ajvOptions).compile(getJsonSchema("CreateResult"));

const template = { id: "site", version: "1.0.0", title: "Site", description: "A static site" };
const remote = {
  kind: "git",
  url: "https://example.com/site.git",
  commit: "0123456789abcdef0123456789abcdef01234567",
  subdir: "starters/site",
} as const;
const approval = { requirement: "consent", trustReasons: [], items: [{ kind: "files" }] } as const;

const described = {
  status: "described",
  template,
  source: remote,
  target: "new",
  questions: [
    {
      name: "title",
      type: "text",
      message: "Page title",
      default: "Welcome",
      flag: "title",
      address: "title",
    },
  ],
  values: {},
  steps: [{ id: "files", files: { directory: "files" } }],
  files: [
    { path: "README.md", action: "render" },
    { path: "public/index.html", action: "copy" },
  ],
  approval,
} as const;

const { files: _files, ...withoutFiles } = described;
const localDescribed = { ...withoutFiles, source: { kind: "local" } } as const;

const plan = {
  template,
  source: { kind: "local" },
  mode: "new",
  project: "/projects/site",
  destination: "/projects/site",
  instance: "site",
  answers: { title: "Welcome", count: 2, enabled: true, tags: ["a", "b"] },
  files: [
    {
      path: "README.md",
      action: "render",
      digest: "a".repeat(64),
      byteLength: 12,
      mode: "0644",
      replaced: false,
      existed: false,
    },
    {
      path: ".lando.yml",
      action: "copy",
      digest: "b".repeat(64),
      byteLength: 40,
      mode: "0644",
      replaced: false,
      existed: false,
    },
  ],
  unchanged: [],
  messages: ["Run lando start."],
  lando: { app: "site", root: ".lando.yml", fragments: [{ path: ".lando/web.yml", included: true }] },
} as const;

const planned = {
  status: "planned",
  ...plan,
  steps: [
    { id: "files", kind: "files", status: "planned" },
    { id: "extra", kind: "message", status: "skipped" },
  ],
  approval: { requirement: "exempt", trustReasons: [], items: [] },
} as const;

const secretFile = {
  path: ".env.local",
  action: "render",
  mode: "0600",
  replaced: false,
  existed: false,
  secret: true,
} as const;

const digest = `v1:${"c".repeat(64)}`;
const plannedConsent = {
  ...planned,
  approval: {
    requirement: "consent",
    trustReasons: [],
    items: [{ kind: "files" }],
    planDigest: digest,
  },
} as const;
const plannedTrust = {
  ...planned,
  approval: {
    requirement: "trust",
    trustReasons: ["host-exposure"],
    items: [{ kind: "files" }],
  },
} as const;
const created = {
  status: "created",
  ...plan,
  steps: [{ id: "files", kind: "files", status: "completed" }],
  consent: "exempt",
  started: false,
} as const;

const addPlan = {
  ...plan,
  mode: "add",
  project: "/projects/site",
  destination: "/projects/site/web/modules/custom/news",
  instance: "news",
  unchanged: [".lando/news.yml"],
  files: [
    {
      path: "web/modules/custom/news/news.info.yml",
      action: "render",
      digest: "a".repeat(64),
      byteLength: 12,
      mode: "0644",
      replaced: false,
      existed: false,
    },
    {
      path: "package.json",
      action: "merge",
      digest: "b".repeat(64),
      byteLength: 40,
      mode: "0640",
      replaced: false,
      existed: true,
    },
  ],
  lando: { root: ".lando.ts", fragments: [{ path: ".lando/news.yml", included: false }] },
} as const;

describe("create result contract", () => {
  test.each([
    ["described", described],
    ["planned", planned],
    ["planned consent with a plan digest", plannedConsent],
    [
      "planned consent without a plan digest",
      { ...plannedConsent, approval: { ...plannedConsent.approval, planDigest: undefined } },
    ],
    ["planned trust", plannedTrust],
    ["created", created],
    ["created with a secret file", { ...created, files: [...plan.files, secretFile] }],
    ["created with --approve", { ...created, consent: "approved" }],
    [
      "add-mode planned with subfolder, existing merge, and omitted lando.app",
      {
        status: "planned",
        ...addPlan,
        files: [addPlan.files[0], { ...addPlan.files[1], added: ['    "news": "vite build"'] }],
        steps: [{ id: "files", kind: "files", status: "planned" }],
        approval: { requirement: "trust", trustReasons: ["existing-project"], items: [{ kind: "files" }] },
      },
    ],
    [
      "add-mode created with trust-once",
      {
        status: "created",
        ...addPlan,
        steps: [{ id: "files", kind: "files", status: "completed" }],
        consent: "trust-once",
        started: false,
      },
    ],
    ["recipe-only planned", { ...planned, lando: { app: "site", root: ".lando.yml", fragments: [] } }],
    ["local described", { ...localDescribed, extends: { id: "base", source: "bundled" } }],
    ["bundled described", { ...localDescribed, source: { kind: "bundled" } }],
  ] as const)("round-trips a %s result", (_name, value) => {
    const input = JSON.parse(JSON.stringify(value));
    const decoded = Result.getOrThrow(decode(input, strict));
    expect(decoded).toEqual(input);
    const encoded = Schema.encodeSync(CreateResult)(decoded);
    expect(encoded).toEqual(input);
    expect(validate(input), JSON.stringify(validate.errors)).toBe(true);
  });

  test("decodes each arm through its own export", () => {
    expect(Result.isSuccess(Schema.decodeUnknownResult(TemplateDescription)(described, strict))).toBe(true);
    expect(Result.isSuccess(Schema.decodeUnknownResult(TemplateDescription)(localDescribed, strict))).toBe(
      true,
    );
    expect(Result.isSuccess(Schema.decodeUnknownResult(TemplatePlanResult)(planned, strict))).toBe(true);
    expect(Result.isSuccess(Schema.decodeUnknownResult(TemplatePlanResult)(created, strict))).toBe(false);
  });

  test.each([
    ["a described result with a destination", { ...described, destination: "/projects/site" }],
    ["a planned result with consent", { ...planned, consent: "exempt" }],
    [
      "a planned result with a completed step",
      { ...planned, steps: [{ id: "files", kind: "files", status: "completed" }] },
    ],
    [
      "a created result with a planned step",
      { ...created, steps: [{ id: "files", kind: "files", status: "planned" }] },
    ],
    ["a created result with approval", { ...created, approval: planned.approval }],
    [
      "a described result with a plan digest",
      { ...described, approval: { ...approval, planDigest: digest } },
    ],
    [
      "a planned consent result with a malformed plan digest",
      { ...plannedConsent, approval: { ...plannedConsent.approval, planDigest: "v1:abc" } },
    ],
    [
      "a planned consent result with an uppercase plan digest",
      { ...plannedConsent, approval: { ...plannedConsent.approval, planDigest: `v1:${"A".repeat(64)}` } },
    ],
    [
      "a planned exempt result with a plan digest",
      { ...planned, approval: { ...planned.approval, planDigest: digest } },
    ],
    [
      "a planned trust result with a plan digest",
      { ...plannedTrust, approval: { ...plannedTrust.approval, planDigest: digest } },
    ],
    [
      "a created result with a preview of added lines",
      { ...created, files: [{ ...plan.files[0], added: ["Welcome"] }] },
    ],
    ["a created result that started the app", { ...created, started: true }],
    ["a secret file with a digest", { ...created, files: [{ ...secretFile, digest: "a".repeat(64) }] }],
    ["a secret file with a size", { ...created, files: [{ ...secretFile, byteLength: 12 }] }],
    ["an ordinary file without a digest", { ...created, files: [{ ...secretFile, secret: undefined }] }],
    ["local provenance with a commit", { ...planned, source: { kind: "local", commit: remote.commit } }],
    ["remote provenance without a commit", { ...planned, source: { kind: "git", url: remote.url } }],
    ["a merged file in a described inventory", { ...described, files: [{ path: "a", action: "merge" }] }],
    ["a local description with a file inventory", { ...described, source: { kind: "local" } }],
    ["a bundled description with a file inventory", { ...described, source: { kind: "bundled" } }],
    ["a Git description without a file inventory", withoutFiles],
    [
      "an index description without a file inventory",
      { ...withoutFiles, source: { ...remote, kind: "index" } },
    ],
  ] as const)("rejects %s", (_name, value) => {
    expect(Result.isFailure(decode(value, strict))).toBe(true);
    expect(validate(JSON.parse(JSON.stringify(value)))).toBe(false);
  });
});
