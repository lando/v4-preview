import { emitLandofileYamlEither } from "@lando/sdk/landofile";
import { Predicate, Result } from "effect";

export const authoredTreesEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => authoredTreesEqual(value, right[index]))
    );
  }
  if (!Predicate.isObject(left) || !Predicate.isObject(right)) return false;
  const keys = Reflect.ownKeys(left);
  const otherKeys = Reflect.ownKeys(right);
  return (
    keys.length === otherKeys.length &&
    keys.every(
      (key) => otherKeys.includes(key) && authoredTreesEqual(Reflect.get(left, key), Reflect.get(right, key)),
    )
  );
};

/** Full re-emission, only when nothing authored would be lost: a blank file or one already in canonical form. */
export const canonicalRewrite = (
  source: string,
  original: Record<string, unknown>,
  next: unknown,
): string | undefined => {
  const before = emitLandofileYamlEither(original);
  const blank = source.trim() === "";
  if (!blank && (Result.isFailure(before) || before.success !== source)) return undefined;
  if (!Predicate.isObject(next) || Array.isArray(next)) return undefined;
  const emitted = emitLandofileYamlEither(next);
  return Result.isFailure(emitted) ? undefined : emitted.success;
};
