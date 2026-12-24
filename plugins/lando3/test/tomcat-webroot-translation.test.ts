import { describe, expect, test } from "bun:test";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect } from "effect";
import { lowerCatalogCommon } from "../src/lower-catalog-common.ts";
import type { ServiceLoweringContext } from "../src/lowering-contract.ts";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { makeTestTranslator as makeLando3ConfigTranslator, testPorts } from "./fixtures/test-ports.ts";

const ctx: ServiceLoweringContext = {
  serviceFacts: testPorts().serviceFacts,
  serviceName: "java",
  keyPath: ["services", "java"],
  fallbackSourceId: ".lando.yml",
  occurrenceAt: () => undefined,
  topLevel: { excludes: [], includes: [] },
};
const translate = (text: string) =>
  Effect.runPromise(
    makeLando3ConfigTranslator({ decomposers: new Map(), redactor: createRedactor("secrets") }).translate(
      documentSet([document(".lando.yml", text)]),
    ),
  );

describe("Tomcat legacy webroot lowering", () => {
  test.each([undefined, null, 42])("preserves an authored non-string webroot %j", (webroot) => {
    // Given: an authored value that cannot be joined as a literal path.
    const service = { type: "tomcat:10", webroot };
    // When: the service is lowered.
    const result = lowerCatalogCommon(service, ctx);
    // Then: the value survives unchanged with ROOT-directory remediation.
    expect(result.patch).toEqual({ type: "tomcat:10", webroot });
    expect(result.patch).toHaveProperty("webroot");
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        kind: "needs-review",
        keyPath: [...ctx.keyPath, "webroot"],
        remediation: expect.stringContaining("<legacy root>/webapps/ROOT"),
      }),
    ]);
  });

  test.each(["!load", "!import"])(
    "reports a parsed %s webroot as unsupported without emitting its marker",
    async (tag) => {
      // Given: a tagged webroot referring to a file that conversion must not read.
      const text = `services:\n  java:\n    type: tomcat:10\n    webroot: ${tag} deploy-root.txt\n`;
      // When: a complete legacy document is translated.
      const result = await translate(text);
      // Then: unsupported references cannot enter native authoring schemas.
      expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
        {
          services: {
            java: {
              type: "tomcat:10",
            },
          },
        },
      ]);
      expect(result.diagnostics).toEqual([
        expect.objectContaining({ kind: "unsupported", keyPath: [...ctx.keyPath, "webroot"] }),
      ]);
    },
  );

  test.each([
    ["", "/app/webapps/ROOT"],
    [", webroot: site", "/app/site/webapps/ROOT"],
    [", webroot: /site", "/app/site/webapps/ROOT"],
  ])("serves the same directory without the app mounted%s", async (webroot, expected) => {
    for (const appMount of [false, "disabled", "off"]) {
      const result = await translate(
        `services: {java: {type: "tomcat:10", app_mount: ${appMount}${webroot}}}`,
      );
      expect(result.outputs.map(({ fragment }) => fragment)).toEqual([
        { services: { java: { type: "tomcat:10", appMount: false, webroot: expected } } },
      ]);
    }
  });
});
