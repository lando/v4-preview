import { expect, test } from "bun:test";
import { httpsAlternative, httpsRouteCoverageGap } from "../../src/planner/route-coverage.ts";

test.each([
  ["localhost", "https"],
  ["app.localhost", "both"],
  ["*.demo.localhost", "https"],
  ["app.lndo.site", "https"],
  ["*.app.lndo.site", "both"],
  ["*-app.lndo.site", "https"],
  ["wild.*.app.lndo.site", "http"],
  ["*.localhost", "http"],
] as const)("%s over %s needs no change", (hostname, scheme) => {
  expect(httpsRouteCoverageGap(hostname, scheme)).toBeUndefined();
});

test.each([
  ["wild.*.app.lndo.site", "https", "*.app.lndo.site"],
  ["*.*.lndo.site", "both", "*.lndo.site"],
  ["a-*.b*.app.lndo.site", undefined, "*.app.lndo.site"],
  ["app.lndo.*", "https", undefined],
  ["*.localhost", "https", undefined],
  ["api-*.localhost", "both", undefined],
  ["a.*.localhost", "https", undefined],
  ["*.*.localhost", "https", undefined],
] as const)("%s over %s suggests %s", (hostname, scheme, replacement) => {
  const gap = httpsRouteCoverageGap(hostname, scheme);
  expect(gap).toBeDefined();
  expect(gap?.replacement).toBe(replacement);
});

test("a wildcard over a single-label domain explains the suffix rule without suggesting *.localhost", () => {
  // Given / When
  const gap = httpsRouteCoverageGap("*.localhost", "https");

  // Then
  expect(gap).toBeDefined();
  if (gap === undefined) throw new Error("Expected a coverage gap for *.localhost");
  expect(gap.message).toContain("single-label");
  expect(gap.message).toContain("*.demo.localhost");
  expect(gap.message).toContain("*.lndo.site");
  const alternative = httpsAlternative(gap);
  expect(alternative).toContain('"app.localhost"');
  expect(alternative).toContain('"*.app.localhost"');
  expect(alternative).not.toContain('"*.localhost"');
});

test("a deep wildcard under a single-label domain never suggests an invalid wildcard replacement", () => {
  // Given / When
  const gap = httpsRouteCoverageGap("a.*.localhost", "https");

  // Then
  expect(gap).toBeDefined();
  if (gap === undefined) throw new Error("Expected a coverage gap for a.*.localhost");
  expect(gap.replacement).toBeUndefined();
  const alternative = httpsAlternative(gap);
  expect(alternative).toContain('"app.localhost"');
  expect(alternative).toContain('"*.app.localhost"');
  expect(alternative).not.toContain('"*.localhost"');
});

test("a coverable deep wildcard still names the broadest coverable pattern", () => {
  // Given / When
  const gap = httpsRouteCoverageGap("wild.*.app.lndo.site", "https");

  // Then
  expect(gap).toBeDefined();
  if (gap === undefined) throw new Error("Expected a coverage gap for a deep wildcard");
  expect(httpsAlternative(gap)).toBe('Use "*.app.lndo.site" to serve it over HTTPS');
});
