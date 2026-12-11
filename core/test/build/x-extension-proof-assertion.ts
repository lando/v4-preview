import {
  type JsonValue,
  childPath,
  isJsonObject,
  jsonEquals,
} from "../../../scripts/schema-compatibility/model.ts";

const MAX_DIFFERENCES = 5;
const MAX_EXCERPT = 100;

const excerpt = (value: JsonValue | undefined): string => {
  if (value === undefined) return "<missing>";
  const text = JSON.stringify(value);
  return text.length > MAX_EXCERPT ? `${text.slice(0, MAX_EXCERPT)}…` : text;
};

function* differences(
  replayed: JsonValue | undefined,
  current: JsonValue | undefined,
  path: string,
): Generator<string> {
  if (replayed === current) return;
  if (Array.isArray(replayed) && Array.isArray(current)) {
    for (let index = 0; index < Math.max(replayed.length, current.length); index++) {
      yield* differences(replayed[index], current[index], `${path}[${index}]`);
    }
  } else if (isJsonObject(replayed) && isJsonObject(current)) {
    for (const key of new Set([...Object.keys(replayed), ...Object.keys(current)])) {
      yield* differences(
        Object.hasOwn(replayed, key) ? replayed[key] : undefined,
        Object.hasOwn(current, key) ? current[key] : undefined,
        childPath(path, key),
      );
    }
  } else {
    const marker = replayed === undefined ? "+" : current === undefined ? "-" : "~";
    yield `${marker} ${path}: replayed ${excerpt(replayed)}; current ${excerpt(current)}`;
  }
}

export const assertProofEquals = (replayed: JsonValue | undefined, current: JsonValue | undefined): void => {
  if (jsonEquals(replayed, current)) return;
  const lines: string[] = [];
  for (const difference of differences(replayed, current, "$")) {
    if (lines.length === MAX_DIFFERENCES) {
      lines.push("… more differences omitted");
      break;
    }
    lines.push(difference);
  }
  throw new Error(
    [
      "Closed x-* proof subtree differs:",
      ...lines,
      "A Landofile schema change needs a reviewed replay step appended to the evolve chains; see core/test/build/x-extension-schedule-overlap-proof.ts for the pattern.",
    ].join("\n"),
  );
};
