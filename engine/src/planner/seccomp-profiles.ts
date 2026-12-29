import { mountedFileBytes } from "@lando/landofile/candidate-root";
import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { LandofileValidationError, isErrnoCode } from "@lando/sdk/errors";
import { type ServiceConfig, validationIssue } from "@lando/sdk/schema";
import { Effect, Predicate } from "effect";
import { readHostFile } from "../project-approval/host-files.ts";
import { bindSource } from "./authored-mount-entry.ts";
import { requireOfferedInput } from "./input-availability.ts";

const PROFILE_MAX_BYTES = 256 * 1024;

type SeccompProfile =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "text"; readonly text: string };

/** The profile that a `security_opt` entry gives, unless it names one the container engine has. */
export const seccompProfile = (option: unknown): SeccompProfile | undefined => {
  if (typeof option !== "string" || !/^seccomp[:=]/u.test(option)) return undefined;
  const value = option.slice("seccomp=".length);
  if (value === "" || value === "unconfined" || value === "builtin") return undefined;
  return value.trimStart().startsWith("{") ? { kind: "text", text: value } : { kind: "file", path: value };
};

/** Without the space between tokens. Printing the parsed profile could change its 64-bit numbers. */
const compact = (json: string): string => json.replace(/("(?:[^"\\]|\\.)*")|\s+/gu, "$1");

const isProfile = (text: string): boolean => {
  try {
    const profile: unknown = JSON.parse(text);
    return Predicate.isObject(profile) && typeof profile.defaultAction === "string";
  } catch {
    return false;
  }
};

const readProfile = async (path: string) => {
  const candidate = mountedFileBytes(path);
  const read =
    candidate === undefined
      ? await readHostFile(path, { limit: PROFILE_MAX_BYTES })
      : ({ kind: "content", content: candidate } as const);
  if (read.kind !== "content") return read;
  if (read.content.length > PROFILE_MAX_BYTES) return { kind: "too-large" } as const;
  const text = new TextDecoder().decode(read.content);
  return isProfile(text)
    ? ({ kind: "profile", text: compact(text) } as const)
    : ({ kind: "invalid" } as const);
};

const covered = (text: string) => ["seccomp", sha256Hex(compact(text))] as const;

/** What an approval of planned options covers. Each profile counts by its rules, not by its spacing. */
export const coveredPlannedOptions = (options: unknown): unknown =>
  Array.isArray(options)
    ? options.map((option) => {
        const profile = seccompProfile(option);
        return profile?.kind === "text" ? covered(profile.text) : option;
      })
    : options;

/**
 * What an approval of the options of a Landofile covers, or undefined when a profile can't be read.
 * `planned` are the same options after planning, which already read the profiles.
 */
export const coveredAuthoredOptions = Effect.fnUntraced(function* (
  appRoot: string,
  options: unknown,
  planned: unknown,
) {
  if (!Array.isArray(options)) return options;
  const all: unknown[] = [];
  for (const [index, option] of options.entries()) {
    const profile = seccompProfile(option);
    if (profile?.kind !== "file") {
      all.push(profile === undefined ? option : covered(profile.text));
      continue;
    }
    const settled = Array.isArray(planned) ? seccompProfile(planned[index]) : undefined;
    const text =
      settled?.kind === "text"
        ? settled.text
        : yield* Effect.tryPromise(() => readProfile(bindSource(profile.path, appRoot))).pipe(
            Effect.map((read) => (read.kind === "profile" ? read.text : undefined)),
            Effect.orElseSucceed(() => undefined),
          );
    if (text === undefined) return undefined;
    all.push(covered(text));
  }
  return all;
});

/**
 * Puts the text of each seccomp profile in the place of its path. Podman would look for the path from its
 * own folder, and Docker takes no path at all. The text also makes an edit of the profile a change of the
 * service, which needs an approval and a new container.
 */
export const inlineSeccompProfiles = Effect.fnUntraced(function* (input: {
  readonly appRoot: string;
  readonly serviceName: string;
  readonly file: string;
  readonly options: ServiceConfig["security_opt"];
}) {
  const { appRoot, serviceName, options } = input;
  if (options === undefined) return undefined;
  return yield* Effect.forEach(options, (option, index) =>
    Effect.gen(function* () {
      const profile = seccompProfile(option);
      if (profile === undefined) return option;
      const path = ["services", serviceName, "security_opt", index];
      const refuse = (message: string, remediation: string) =>
        new LandofileValidationError({
          message,
          remediation,
          file: input.file,
          issues: [validationIssue(path, message, remediation)],
        });
      const format =
        "Use a JSON object with a defaultAction, which is the format that Docker and Podman read.";
      if (profile.kind === "text") {
        if (isProfile(profile.text)) return `seccomp=${compact(profile.text)}`;
        return yield* refuse(`Service ${serviceName} has a seccomp profile that Lando can't read.`, format);
      }
      const resolvedPath = bindSource(profile.path, appRoot);
      const subject = `the seccomp profile ${profile.path} of service ${serviceName}`;
      yield* requireOfferedInput({
        what: "Seccomp profile",
        declaredBy: `for service ${serviceName}`,
        path,
        authoredPath: profile.path,
        resolvedPath,
      });
      const read = yield* Effect.tryPromise(() => readProfile(resolvedPath)).pipe(
        mapFailures(({ cause }) =>
          isErrnoCode(cause, "ENOENT")
            ? refuse(
                `Lando can't find ${subject}.`,
                `Create ${resolvedPath}, or remove the option from security_opt.`,
              )
            : refuse(`Lando can't read ${subject}.`, `Check that ${resolvedPath} is a file you can read.`),
        ),
      );
      switch (read.kind) {
        case "profile":
          return `seccomp=${read.text}`;
        case "invalid":
          return yield* refuse(`Lando can't use ${subject}, because it isn't a profile.`, format);
        case "too-large":
          return yield* refuse(
            `Lando can't use ${subject}, because it is larger than ${PROFILE_MAX_BYTES / 1024} KiB.`,
            "Use a smaller profile.",
          );
        case "not-a-file":
          return yield* refuse(`Lando can't use ${subject}, because it isn't a file.`, "Name a JSON file.");
        case "refused":
          return yield* refuse(
            `Lando can't read ${subject}, because it is changing.`,
            "Run the command again.",
          );
        default:
          return read satisfies never;
      }
    }),
  );
});
