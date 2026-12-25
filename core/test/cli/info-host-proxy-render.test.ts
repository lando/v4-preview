import { expect, test } from "bun:test";
import type { InfoAppResult } from "@lando/sdk/schema";
import { buildInfoSummary, renderInfoAppResult } from "../../src/cli/commands/info-render.ts";
import { decorated, result, service } from "./info-storage-fixtures.ts";
import { findSection, sectionRows } from "./ui-document-test-helpers.ts";

test.each(["available", "unavailable", undefined] as const)(
  "human info shows only applicable host-proxy unavailability: %s",
  (availability) => {
    // Given
    const info: InfoAppResult = {
      ...result(service("web", [])),
      ...(availability === undefined
        ? {}
        : {
            hostProxy: {
              runLando: {
                availability,
                ...(availability === "unavailable" ? { reason: "Provider has no container target." } : {}),
              },
            },
          }),
    };
    // When
    const section = findSection(buildInfoSummary(info), "Host proxy");
    const plain = renderInfoAppResult(info);
    const panel = renderInfoAppResult(info, decorated(160));
    // Then
    if (availability === "unavailable") {
      expect(sectionRows(section)[0]).toMatchObject({
        value: "unavailable",
        fields: [{ label: "reason", value: "Provider has no container target." }],
      });
      expect(plain).toContain("host-proxy");
      expect(panel).toContain("Host proxy");
    } else {
      expect(section).toBeUndefined();
      expect(plain).not.toContain("host-proxy");
      expect(panel).not.toContain("Host proxy");
    }
  },
);
