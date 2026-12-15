import validRange from "semver/ranges/valid.js";

export const isNpmSemverRange = (range: string): boolean =>
  range.trim().length > 0 && validRange(range, { loose: false }) !== null;
