import { lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface SafeTempBase {
  /** Canonical physical path of the selected base, or undefined when no candidate qualifies. */
  readonly base: string | undefined;
  /** Why tests must skip when no candidate qualifies; undefined when `base` is usable. */
  readonly skipReason: string | undefined;
  /** Create a unique temporary directory under the safe base. */
  mkdtemp(prefix: string): Promise<string>;
  /** Create a unique temporary directory under the safe base synchronously. */
  mkdtempSync(prefix: string): string;
}

const unsafeBaseReason = (candidate: string): string | undefined => {
  let physical: string;
  try {
    physical = realpathSync(candidate);
  } catch (cause) {
    return `cannot resolve ${candidate}: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
  let current = "/";
  const chain = ["/"];
  for (const part of physical.split("/").filter((value) => value.length > 0)) {
    current = join(current, part);
    chain.push(current);
  }
  for (const path of chain) {
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(path);
    } catch (cause) {
      return `cannot inspect ${path}: ${cause instanceof Error ? cause.message : String(cause)}`;
    }
    if (!info.isDirectory()) return `${path} is not a directory`;
    const mode = Number(info.mode) & 0o7777;
    const stickyRoot = (mode & 0o1000) !== 0 && info.uid === 0;
    if (stickyRoot) continue;
    if ((mode & 0o022) !== 0)
      return `${path} is group- or other-writable (mode ${mode.toString(8).padStart(4, "0")})`;
  }
  return undefined;
};

const selectedBase = (): { readonly base?: string; readonly failures: readonly string[] } => {
  const candidates: string[] = [];
  for (const candidate of [tmpdir(), "/tmp"]) {
    if (candidate.length > 0 && !candidates.includes(candidate)) candidates.push(candidate);
  }
  const failures: string[] = [];
  for (const candidate of candidates) {
    const failure = unsafeBaseReason(candidate);
    if (failure === undefined) return { base: realpathSync(candidate), failures };
    failures.push(failure);
  }
  return { failures };
};

const makeSafeTempBase = (base: string | undefined, failures: readonly string[]): SafeTempBase => {
  const skipReason =
    base === undefined
      ? `no temporary directory base with private physical ancestry (${failures.join("; ")})`
      : undefined;
  const requireBase = (): string => {
    if (base === undefined) throw new Error(skipReason);
    return base;
  };
  return {
    base,
    skipReason,
    mkdtemp: (prefix) => mkdtemp(join(requireBase(), prefix)),
    mkdtempSync: (prefix) => mkdtempSync(join(requireBase(), prefix)),
  };
};

/**
 * Select a temporary directory base whose real physical ancestry has no group- or other-writable
 * directory, except sticky root-owned directories such as `/tmp`. Tries `os.tmpdir()` then `/tmp`.
 * When neither qualifies, `base` is undefined and `skipReason` explains why temp tests skip.
 */
export const safeTempBase = (): SafeTempBase => {
  const selected = selectedBase();
  return makeSafeTempBase(selected.base, selected.failures);
};
