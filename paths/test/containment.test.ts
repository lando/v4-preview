import { expect, test } from "bun:test";
import { join, posix, resolve, sep, win32 } from "node:path";
import { isPathWithin } from "../src/paths.ts";

for (const [suffix, contained] of [
  ["", true],
  ["child/file", true],
  ["..local/index.ts", true],
  ["../outside", false],
  ["..", false],
  ["../root-sibling/file", false],
] as const) {
  test(`classifies ${JSON.stringify(suffix)} using path segments`, () => {
    // Given a native-host root and a candidate resolved from authored segments
    const root = resolve("containment-root");
    const candidate = resolve(root, suffix);
    // When lexical containment is evaluated
    const result = isPathWithin(root, candidate);
    // Then only root equality and descendants are accepted
    expect(result).toBe(contained);
  });
}

test("rejects an absolute sibling whose name shares the root prefix", () => {
  // Given sibling paths with a shared string prefix
  const root = resolve("root");
  const candidate = join(`${root}-sibling`, "file");
  // When containment is evaluated
  const result = isPathWithin(root, candidate);
  // Then the sibling is outside
  expect(result).toBe(false);
});

test("uses native host semantics for Windows drive spellings", () => {
  // Given Windows paths, which are absolute only on a Windows host
  const root = "C:\\app";
  const candidate = "D:\\app\\file";
  // When containment is evaluated without platform injection
  const result = isPathWithin(root, candidate);
  // Then distinct drives are not descendants on either host
  expect(result).toBe(false);
});

test("handles same-drive descendants with the host separator", () => {
  // Given a native path, using a drive root on Windows
  const root = sep === "\\" ? "C:\\app" : resolve("C:\\app");
  const candidate = join(root, "..local", "file");
  // When containment is evaluated
  const result = isPathWithin(root, candidate);
  // Then a dot-prefixed segment stays inside
  expect(result).toBe(true);
});

test("uses the explicit platform's path segments independently of the native host", () => {
  expect(isPathWithin("/app", "/app/..data/file", posix)).toBe(true);
  expect(isPathWithin("/app", "/app/..\\data", posix)).toBe(true);
  expect(isPathWithin("/app", "/app", posix)).toBe(true);
  expect(isPathWithin("/app", "/outside", posix)).toBe(false);

  expect(isPathWithin("C:\\app", "C:\\app\\..data\\file", win32)).toBe(true);
  expect(isPathWithin("C:\\app", "c:\\APP", win32)).toBe(true);
  expect(isPathWithin("C:\\app", "C:\\outside", win32)).toBe(false);
  expect(isPathWithin("C:\\app", "D:\\app\\file", win32)).toBe(false);
});

/** Every path of up to three segments from `a`, `b`, `..`, `.`, empty, and `..a`, absolute or relative, with or without a trailing separator. */
const segmentPaths = (): readonly string[] => {
  const segments = ["a", "b", "..", ".", "", "..a"];
  const sequences: string[][] = [[]];
  for (const sequence of sequences)
    if (sequence.length < 3) for (const segment of segments) sequences.push([...sequence, segment]);
  const spellings = sequences.flatMap((sequence) =>
    ["/", ""].flatMap((prefix) => ["", "/"].map((trailing) => `${prefix}${sequence.join("/")}${trailing}`)),
  );
  return [...new Set(spellings)];
};

test("agrees with node:path resolution for every pair of paths of up to three segments from a, b, .., ., empty, and ..a", () => {
  // Given every ordered pair of short paths, and containment defined as resolving to the root or below it
  const paths = segmentPaths().map((path) => ({ path, resolved: resolve(path) }));
  const resolvedWithin = (root: string, candidate: string): boolean =>
    candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
  // When lexical containment is evaluated for each pair
  const disagreements = paths.flatMap((root) =>
    paths.flatMap((candidate) =>
      isPathWithin(root.path, candidate.path) === resolvedWithin(root.resolved, candidate.resolved)
        ? []
        : [{ root: root.path, candidate: candidate.path }],
    ),
  );
  // Then it matches the resolved ground truth everywhere
  expect(disagreements).toEqual([]);
});
