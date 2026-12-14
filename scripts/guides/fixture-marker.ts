/**
 * The `# lando-lint: expect-invalid <reason>` marker a guide fixture Landofile carries on line 1
 * when it deliberately fails native authoring decode. A reason beginning with
 * `app:config:lint ` instead names the expected app lint violations (`rule@path` tokens).
 */
const MARKER = /^\s*# lando-lint: expect-invalid\s+(.+)$/;

export type ExpectInvalidMarker = { readonly line: number } & (
  | { readonly stage: "schema"; readonly reason: string }
  | { readonly stage: "app-lint"; readonly violations: readonly string[] }
);

/** Every marker line, wherever it sits; lint:guides reports one that is not on line 1. */
export const expectInvalidMarkers = (content: string): ReadonlyArray<ExpectInvalidMarker> =>
  content
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .flatMap((line, index): readonly ExpectInvalidMarker[] => {
      const reason = MARKER.exec(line)?.[1]?.trim();
      if (reason === undefined) return [];
      const appLint = "app:config:lint ";
      return reason.startsWith(appLint)
        ? [{ line: index + 1, stage: "app-lint", violations: reason.slice(appLint.length).split(/\s+/) }]
        : [{ line: index + 1, stage: "schema", reason }];
    });

export const expectInvalidMarker = (content: string): ExpectInvalidMarker | undefined =>
  expectInvalidMarkers(content).find(({ line }) => line === 1);
