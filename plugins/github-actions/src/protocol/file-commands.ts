import { Effect, Redacted } from "effect";
import { protocolError } from "./error.ts";

const maxBytes = 1024 * 1024;
const maxRecords = 4096;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const envKey = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const commandKey = /^[A-Za-z_][A-Za-z0-9_.-]*$/u;
const protectedEnv = /^(?:GITHUB_|RUNNER_|LD_|DYLD_|NODE_OPTIONS$|BASH_ENV$|ENV$|PATH$)/iu;

type Input = { readonly bytes: Uint8Array } & (
  | { readonly kind: "env" | "output" | "path" | "summary" }
  | { readonly kind: "state"; readonly owner: symbol }
);

type Values = ReadonlyMap<string, string>;
type ParsedFile =
  | { readonly kind: "env" | "output"; readonly values: Values }
  | { readonly kind: "state"; readonly forPost: (owner: symbol) => Values | undefined }
  | { readonly kind: "path"; readonly paths: readonly string[] }
  | { readonly kind: "summary"; readonly text: string };

const safePath = (path: string): boolean =>
  path.startsWith("/") &&
  path.length < 4096 &&
  new TextEncoder().encode(path).length < 4096 &&
  !path.includes("//") &&
  !/[:\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) &&
  !path.split("/").some((part) => part === "." || part === "..");

/** Parse only supplied bytes. File custody and environment merge policy belong to the caller. */
export const parseFileCommand = (
  input: Input,
): Effect.Effect<Redacted.Redacted<ParsedFile>, ReturnType<typeof protocolError>> =>
  Effect.gen(function* () {
    if (!(input.bytes instanceof Uint8Array) || (input.kind === "state" && typeof input.owner !== "symbol"))
      return yield* protocolError("invalid-file");
    if (input.bytes.byteLength > maxBytes) return yield* protocolError("limit");
    let text: string;
    try {
      text = decoder.decode(input.bytes);
    } catch {
      return yield* protocolError("invalid-file");
    }
    if (text.includes("\0")) return yield* protocolError("invalid-file");
    if (input.kind === "summary") return { kind: "summary", text } as const;

    let offset = 0;
    const readLine = (): string => {
      const lf = text.indexOf("\n", offset);
      const start = offset;
      offset = lf === -1 ? text.length : lf + 1;
      if (lf === -1) return text.slice(start);
      return text.slice(start, lf > start && text[lf - 1] === "\r" ? lf - 1 : lf);
    };

    const values = new Map<string, string>();
    const paths: string[] = [];
    let count = 0;
    while (offset < text.length) {
      const line = readLine();
      if (line === "") continue;
      if (++count > maxRecords) return yield* protocolError("limit");
      if (input.kind === "path") {
        if (!safePath(line)) return yield* protocolError("invalid-file");
        paths.push(line);
        continue;
      }

      const equals = line.indexOf("=");
      const heredoc = line.indexOf("<<");
      const multiline = heredoc >= 0 && (equals < 0 || heredoc < equals);
      const separator = multiline ? heredoc : equals;
      if (separator < 1) return yield* protocolError("invalid-file");
      if (separator > 256) return yield* protocolError("limit");
      const key = line.slice(0, separator);
      if (
        !(input.kind === "output" ? commandKey : envKey).test(key) ||
        (input.kind === "env" && protectedEnv.test(key))
      )
        return yield* protocolError("invalid-file");
      if (!multiline) {
        values.set(key, line.slice(separator + 1));
        continue;
      }

      const delimiter = line.slice(separator + 2);
      if (delimiter.length > 256 || delimiter.length === 0 || delimiter.includes("\r"))
        return yield* protocolError("invalid-file");
      const start = offset;
      let end = start;
      let closed = false;
      while (offset < text.length) {
        const lineStart = offset;
        const body = readLine();
        if (body === delimiter) {
          closed = true;
          break;
        }
        end = lineStart + body.length;
      }
      if (!closed) return yield* protocolError("invalid-file");
      values.set(key, text.slice(start, end));
    }

    if (input.kind === "path") return { kind: "path", paths } as const;
    if (input.kind === "state") {
      const owner = input.owner;
      return {
        kind: "state",
        forPost: (candidate: symbol) => (candidate === owner ? values : undefined),
      } as const;
    }
    return { kind: input.kind, values } as const;
  }).pipe(Effect.map((value) => Redacted.make<ParsedFile>(value)));
