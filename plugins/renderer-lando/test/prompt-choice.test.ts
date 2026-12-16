import { describe, expect, test } from "bun:test";

import {
  checkedIndicesFromDefault,
  formatWizardBreadcrumbs,
  isDeclinedType,
  isYesDefault,
  selectedChoiceIndex,
} from "../src/opentui/prompt-choice.ts";

const flavors = [
  { value: "vanilla", label: "Vanilla" },
  { value: "chocolate", label: "Chocolate" },
  { value: "strawberry", label: "Strawberry" },
];

// value 1 lives at index 1, so a literal-value match resolves differently than the 1-based index.
const ports = [
  { value: 3, label: "c" },
  { value: 1, label: "a" },
  { value: 2, label: "b" },
];

describe("prompt-choice default resolution", () => {
  test("checkedIndicesFromDefault resolves value and label tokens, not only indices", () => {
    expect([...checkedIndicesFromDefault(flavors, "vanilla,strawberry")].sort()).toEqual([0, 2]);
    expect([...checkedIndicesFromDefault(flavors, "Chocolate")].sort()).toEqual([1]);
    expect([...checkedIndicesFromDefault(flavors, "1,3")].sort()).toEqual([0, 2]);
  });

  test("numeric-valued choices match literal values before the index fallback", () => {
    expect([...checkedIndicesFromDefault(ports, "1")]).toEqual([1]);
    expect(selectedChoiceIndex(ports, "1")).toBe(1);
  });

  test("selectedChoiceIndex resolves value, label, then 1-based index", () => {
    expect(selectedChoiceIndex(flavors, "strawberry")).toBe(2);
    expect(selectedChoiceIndex(flavors, "Chocolate")).toBe(1);
    expect(selectedChoiceIndex(flavors, "2")).toBe(1);
    expect(selectedChoiceIndex(flavors, undefined)).toBe(0);
    expect(selectedChoiceIndex(flavors, undefined, true)).toBe(0);
    expect(selectedChoiceIndex(flavors, "Chocolate", true)).toBe(2);
  });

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
