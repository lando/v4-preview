import { describe, expect, test } from "bun:test";
import type { GuideLintDiagnostic } from "../../../scripts/lint-guides.ts";
import { lintYamlDocument, lintYamlFences } from "../../../scripts/lint-guides-yaml-fence.ts";

describe("YAML fence applicability", () => {
  test.each([
    ["unknown sibling", "services:\n  web:\n    imgae: nginx\nservcies: {}", undefined, true],
    ["flow mapping with unknown sibling", "services: {web: {imgae: nginx}}\nservcies: {}", undefined, true],
    ["Actions", "name: CI\non: push\njobs: {}", undefined, false],
    ["Kubernetes", "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: example}", undefined, false],
    ["recipe manifest", "id: example\ntitle: Example\nversion: 0.1.0", undefined, false],
    ["command envelope", "apiVersion: v4\ncommand: app:info\nok: true\nresult: {}", undefined, false],
    ["events fragment", "events:\n  pre-build:\n    - task: lint", undefined, false],
    ["router fragment", "router:\n  httpPort: 8080", undefined, false],
    ["global router", "router:\n  defaultDomain: example.test", undefined, false],
    ["global events", "eventDelivery:\n  queueCapacity: 32", undefined, false],
    [
      "global overlapping keys",
      "router:\n  defaultDomain: example.test\neventDelivery:\n  queueCapacity: 32",
      undefined,
      false,
    ],
    ["invalid global router", "router:\n  defaultDomain: 32", undefined, true],
    ["invalid global events", "eventDelivery:\n  queueCapacity: invalid", undefined, true],
    [
      "mixed document shapes",
      "router:\n  defaultDomain: example.test\nevents:\n  pre-build:\n    - task: lint",
      undefined,
      true,
    ],
    ["overlap with unknown sibling", "router:\n  defaultDomain: example.test\nrouterr: {}", undefined, false],
    [
      "identifiable fragment with global value",
      "services: {}\nrouter:\n  defaultDomain: example.test",
      undefined,
      true,
    ],
    [
      "named document with global value",
      "name: example\nrouter:\n  defaultDomain: example.test",
      undefined,
      true,
    ],
    ["unknown dialect-like sibling", "services:\n  web:\n    imgae: nginx\njobs: {}", undefined, true],
    ["title containing nolint", "services:\n  web:\n    imgae: nginx", 'title="nolint-example.yaml"', true],
    ["quoted nolint title", "services:\n  web:\n    imgae: nginx", 'title="example nolint file"', true],
    ["explicit nolint", "services:\n  web:\n    imgae: nginx", 'title="example file" nolint', false],
    ["bare service", "image: nginx\nhealthcheck: false", undefined, false],
    ["service tls", "tls:\n  cert: true\noutboundProxy:\n  inherit: false", undefined, false],
    ["global tls", "tls:\n  ca:\n    trustHost: false", undefined, false],
    ["tls that fits neither file", "tls:\n  trustHost: false", undefined, true],
    ["invalid bare service", "image: nginx\nimgae: nginx", undefined, true],
  ] as const)("classifies %s before restricted parsing", (_name, value, meta, invalid) => {
    // Given a real fenced YAML node, including metadata.
    const diagnostics: GuideLintDiagnostic[] = [];
    const root = { type: "code", lang: "yaml", value, ...(meta === undefined ? {} : { meta }) };

    // When the fence linter handles it.
    lintYamlFences("probe.mdx", root, diagnostics);

    // Then only identifiable authoring documents produce findings.
    expect(diagnostics.length > 0).toBe(invalid);
  });

  test.each(["full", "fragment"] as const)(
    "keeps explicit %s authoritative for shared keys",
    (formOverride) => {
      // Given a valid global value explicitly declared as a Landofile.
      const diagnostics: GuideLintDiagnostic[] = [];
      // When validating with the explicit form.
      lintYamlDocument({
        sourcePath: "probe.mdx",
        content: "router:\n  defaultDomain: example.test",
        cwd: import.meta.dir,
        fence: { type: "code", lang: "yaml" },
        formOverride,
        code: "guide.yaml-fence.invalid",
        parseCode: "guide.yaml-fence.parse",
        diagnostics,
      });
      // Then the global schema cannot rescue the invalid Landofile.
      expect(diagnostics.map(({ code }) => code)).toEqual(["guide.yaml-fence.invalid"]);
    },
  );
});
