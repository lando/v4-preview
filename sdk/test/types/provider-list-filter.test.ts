import { expect, test } from "bun:test";
import { AppId } from "@lando/sdk/schema";
import type { ListFilter } from "@lando/sdk/services";

test("accepts opt-in unplanned discovery while preserving the default filter", () => {
  // Given
  const defaultFilter: ListFilter = {};
  const discoveryFilter: ListFilter = { includeUnplanned: true };
  // When
  const enabled: boolean | undefined = discoveryFilter.includeUnplanned;
  // Then
  expect(enabled).toBe(true);
  expect(defaultFilter.includeUnplanned).toBeUndefined();
});

test("naming an app takes its kind, and scratch discovery is host-wide only", () => {
  const app = AppId.make("shared-id");
  const filters: ListFilter[] = [
    { app, kind: "user" },
    { app, kind: "scratch", includeUnplanned: true },
    { includeUnplanned: true, includeScratch: true },
    // @ts-expect-error A scratch app and a user app may share one id.
    { app },
    // @ts-expect-error A kind alone does not name an app.
    { kind: "scratch" },
    // @ts-expect-error The kind already says whether scratch containers are wanted.
    { app, kind: "scratch", includeScratch: true },
  ];
  expect(filters).toHaveLength(6);
});
