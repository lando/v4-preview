import { describe, expect, test } from "bun:test";

import { formatWizardBreadcrumbs, isDeclinedType, isYesDefault } from "../src/opentui/prompt-choice.ts";

describe("prompt-choice helpers", () => {
  test("isYesDefault recognizes affirmative defaults and rejects negative/empty values", () => {
    expect(isYesDefault("true")).toBe(true);
    expect(isYesDefault("YES")).toBe(true);
    expect(isYesDefault("1")).toBe(true);
    expect(isYesDefault("false")).toBe(false);
    expect(isYesDefault("no")).toBe(false);
    expect(isYesDefault(undefined)).toBe(false);
  });

  test("isDeclinedType declines secrets and contextual confirm mode, not questionnaire booleans", () => {
    expect(isDeclinedType("secret")).toBe(true);
    expect(isDeclinedType("secret", "normal")).toBe(true);
    expect(isDeclinedType("confirm", "confirm")).toBe(true);
    expect(isDeclinedType("text", "confirm")).toBe(true);
    expect(isDeclinedType("confirm", "normal")).toBe(false);
    expect(isDeclinedType("confirm")).toBe(false);
    expect(isDeclinedType("select", "normal")).toBe(false);
    expect(isDeclinedType("text", "normal")).toBe(false);
  });

  test("formatWizardBreadcrumbs keeps the most recent answers within width", () => {
    const items = [
      { label: "App name", value: "my-site" },
      { label: "PHP version", value: "8.4" },
      { label: "Web server", value: "nginx" },
      { label: "Database", value: "mariadb:11.4" },
    ];
    expect(formatWizardBreadcrumbs([], 60)).toBe("");
    expect(formatWizardBreadcrumbs(items, 100)).toBe(
      "App name: my-site · PHP version: 8.4 · Web server: nginx · Database: mariadb:11.4",
    );
    const trimmed = formatWizardBreadcrumbs(items, 50);
    expect(trimmed).toBe("… · Web server: nginx · Database: mariadb:11.4");
    expect(Bun.stringWidth(trimmed)).toBeLessThanOrEqual(50);

    const tiny = formatWizardBreadcrumbs(items, 14);
    expect(tiny).toBe("Database: mar…");
    expect(Bun.stringWidth(tiny)).toBeLessThanOrEqual(14);
  });
});
