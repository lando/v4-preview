import { expect, test } from "bun:test";
import { isPlanDigest, templatePlanDigest } from "../../src/cli/templates/plan-digest.ts";

type Binding = Parameters<typeof templatePlanDigest>[0];

const base: Binding = {
  provenance: "git",
  source: {
    provenance: ["remote"],
    locator: "https://example.test/template.git#starter",
    revision: "0".repeat(40),
    runnableDigest: "1".repeat(64),
  },
  target: { canonicalDestination: "/projects/demo", mode: "new", occupancy: "missing-or-empty" },
  actions: { steps: [{ kind: "files" }], environments: [], hostExposures: [] },
  files: [
    { path: "README.md", action: "render", mode: "0644", digest: "2".repeat(64), byteLength: 12 },
    { path: "assets/icon.bin", action: "copy", mode: "0644", digest: "3".repeat(64), byteLength: 3 },
  ],
};

const golden = "v1:fcb7d83b791ad855ecd65bede5bfd1802de0b0e612d5c884c30cf8450a29327a";

test("keeps the plan digest golden for a fixed binding", () => {
  expect(templatePlanDigest(base)).toBe(golden);
  expect(
    templatePlanDigest({
      ...base,
      files: [...base.files].reverse(),
    }),
  ).toBe(golden);
});

test.each([
  ["provenance kind", (binding: Binding) => ({ ...binding, provenance: "index" as const })],
  [
    "source locator",
    (binding: Binding) => ({
      ...binding,
      source: { ...binding.source, locator: "https://example.test/template.git#other" },
    }),
  ],
  [
    "source revision",
    (binding: Binding) => ({ ...binding, source: { ...binding.source, revision: "4".repeat(40) } }),
  ],
  [
    "runnable digest",
    (binding: Binding) => ({
      ...binding,
      source: { ...binding.source, runnableDigest: "5".repeat(64) },
    }),
  ],
  [
    "source provenance",
    (binding: Binding) => ({
      ...binding,
      source: { ...binding.source, provenance: ["remote", "local"] as const },
    }),
  ],
  [
    "destination",
    (binding: Binding) => ({
      ...binding,
      target: { ...binding.target, canonicalDestination: "/projects/other" },
    }),
  ],
  ["mode", (binding: Binding) => ({ ...binding, target: { ...binding.target, mode: "add" as const } })],
  [
    "occupancy",
    (binding: Binding) => ({
      ...binding,
      target: { ...binding.target, occupancy: "populated" as const },
    }),
  ],
  [
    "actions",
    (binding: Binding) => ({
      ...binding,
      actions: { ...binding.actions, steps: [{ kind: "message" as const }] },
    }),
  ],
  [
    "host exposures",
    (binding: Binding) => ({
      ...binding,
      actions: { ...binding.actions, hostExposures: ["web"] },
    }),
  ],
  [
    "file path",
    (binding: Binding) => ({
      ...binding,
      files: binding.files.map((file, index) => (index === 0 ? { ...file, path: "docs/README.md" } : file)),
    }),
  ],
  [
    "file action",
    (binding: Binding) => ({
      ...binding,
      files: binding.files.map((file, index) => (index === 0 ? { ...file, action: "copy" as const } : file)),
    }),
  ],
  [
    "file mode",
    (binding: Binding) => ({
      ...binding,
      files: binding.files.map((file, index) => (index === 0 ? { ...file, mode: "0755" } : file)),
    }),
  ],
  [
    "file digest",
    (binding: Binding) => ({
      ...binding,
      files: binding.files.map((file, index) => (index === 0 ? { ...file, digest: "6".repeat(64) } : file)),
    }),
  ],
  [
    "file byte length",
    (binding: Binding) => ({
      ...binding,
      files: binding.files.map((file, index) => (index === 0 ? { ...file, byteLength: 13 } : file)),
    }),
  ],
])("changes the plan digest when %s changes", (_label, change) => {
  expect(templatePlanDigest(change(base))).not.toBe(golden);
});

test.each([`v1:${"0".repeat(64)}`, golden])("accepts the plan digest format %s", (value) => {
  expect(isPlanDigest(value)).toBe(true);
});

test.each([
  "",
  "0".repeat(64),
  `v2:${"0".repeat(64)}`,
  `V1:${"0".repeat(64)}`,
  `v1:${"A".repeat(64)}`,
  `v1:${"0".repeat(63)}`,
  `v1:${"0".repeat(65)}`,
  `v1:${"g".repeat(64)}`,
  "v1:",
])("rejects the malformed plan digest %s", (value) => {
  expect(isPlanDigest(value)).toBe(false);
});
