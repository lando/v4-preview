/** Physical, one-based coordinates of the opening character of a key. */
export interface YamlLocation {
  readonly line: number;
  readonly column: number;
}

export class MinimalYamlError extends Error {
  readonly line: number | undefined;
  readonly column: number | undefined;
  readonly remediation: string;

  constructor(
    category: string,
    at: YamlLocation | undefined,
    options: { readonly remediation?: string | undefined; readonly detail?: string } = {},
  ) {
    super(
      `${category.replace(/\.$/, "")}${at === undefined ? "" : ` at line ${at.line}, column ${at.column}`}${options.detail ?? ""}`,
    );
    this.name = "MinimalYamlError";
    this.line = at?.line;
    this.column = at?.column;
    this.remediation =
      options.remediation ?? "Fix the YAML syntax with `lando config edit` or edit the file directly.";
  }
}

export class DuplicateYamlKeyError extends MinimalYamlError {
  readonly _tag = "DuplicateYamlKeyError";

  constructor(
    readonly key: string,
    readonly first: YamlLocation,
    readonly repeated: YamlLocation,
  ) {
    super(`Duplicate key ${JSON.stringify(key)}`, repeated, {
      remediation: "Keep one entry for the key, combining its settings if needed.",
      detail: ` (first declared at line ${first.line}, column ${first.column}).`,
    });
    this.name = this._tag;
  }
}

export const recordKey = (seen: Map<string, YamlLocation>, key: string, at: YamlLocation): void => {
  const first = seen.get(key);
  if (first !== undefined) throw new DuplicateYamlKeyError(key, first, at);
  seen.set(key, at);
};

// JSON.parse validates flow collections but discards repeated members. On valid JSON,
// only a member name can be followed by a colon, and only braces open or close key scopes.
export const checkJsonKeys = (json: string, start: YamlLocation): void => {
  const scopes: Map<string, number>[] = [];
  const location = (offset: number): YamlLocation => {
    const prefix = json.slice(0, offset);
    const lines = prefix.split("\n");
    return {
      line: start.line + lines.length - 1,
      column: lines.length === 1 ? start.column + offset : offset - prefix.lastIndexOf("\n"),
    };
  };
  for (const token of json.matchAll(/("(?:\\.|[^"\\])*")(\s*:)?|[{}]/g)) {
    if (token[0] === "{") scopes.push(new Map());
    else if (token[0] === "}") scopes.pop();
    else if (token[1] !== undefined && token[2] !== undefined) {
      const scope = scopes.at(-1);
      if (scope === undefined) continue;
      const key: string = JSON.parse(token[1]);
      const first = scope.get(key);
      if (first !== undefined) throw new DuplicateYamlKeyError(key, location(first), location(token.index));
      scope.set(key, token.index);
    }
  }
};
