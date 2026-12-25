import type { ValidationIssuePath } from "../schema/validation-issue.ts";
import { formatValidationIssuePath } from "../schema/validation-issue-path.ts";
import { valueAt } from "../schema/validation-issue-projection.ts";
import {
  DERIVED_SERVICE_FIELDS,
  type ExecutionSiteMatch,
  executionSiteAt,
  isServiceDotenvValuePath,
} from "./execution-site-paths.ts";
import { isPlainRecord } from "./record.ts";
import {
  SECRET_BINDING_SITES_SUGGESTION,
  SECRET_EXPRESSION_SITES_SUGGESTION,
  secretCommandBinding,
} from "./secret-binding-sites.ts";
import { landofilePolicyPath } from "./variant-path.ts";

export interface UnsupportedSecretReferenceInput {
  readonly path: ValidationIssuePath;
  readonly value: string;
  readonly references: readonly string[];
  /** The one expression that reads the secret, when the author wrote no `${secret:...}` here. */
  readonly expression?: string;
  /** Plain-word shell position, when a lowered site refused at load. */
  readonly context?: string;
  /** The authored document, which names the service type and readiness target the advice depends on. */
  readonly document?: unknown;
  readonly defaultServiceType?: string;
}

const list = (values: readonly string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(values);
const usableName = (candidate: unknown): candidate is string =>
  typeof candidate === "string" &&
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(candidate) &&
  candidate !== "LANDO" &&
  candidate !== "__proto__" &&
  !candidate.startsWith("LANDO_");

/** Text Lando writes to a readable file: a config's content or an inline mount's. */
const isInlineFileContent = (authored: ValidationIssuePath): boolean => {
  const path = landofilePolicyPath(authored);
  return (
    path.at(-1) === "content" &&
    ((path.length === 3 && path[0] === "configs") ||
      (path.length === 5 && path[0] === "services" && path[2] === "mounts"))
  );
};

const secretVariableNames = (
  input: { readonly value: string; readonly references: readonly string[] },
  path: ValidationIssuePath,
  site: ExecutionSiteMatch["site"] | undefined,
): ReadonlyMap<string, string> => {
  const names = new Map<string, string>();
  const used = new Set<string>();
  const key = typeof path.at(-1) === "number" ? input.value.slice(0, input.value.indexOf("=")) : path.at(-1);
  for (const reference of new Set(input.references)) {
    const candidates = site === "build-arg" ? [key, reference] : [reference];
    let name = candidates.find(
      (candidate): candidate is string => usableName(candidate) && !used.has(candidate),
    );
    if (name === undefined) {
      let index = 1;
      while (used.has(index === 1 ? "SECRET" : `SECRET_${index}`)) index++;
      name = index === 1 ? "SECRET" : `SECRET_${index}`;
    }
    names.set(reference, name);
    used.add(name);
  }
  return names;
};

export const unsupportedSecretReference = (
  input: UnsupportedSecretReferenceInput,
): {
  readonly message: string;
  readonly suggestion: string;
} => {
  const path = input.path;
  const match = executionSiteAt(path);
  const site = match?.site;
  const relative = match?.relativePath ?? [];
  const names = secretVariableNames(input, path, site);
  const environmentNames = [...names.values()];
  const name = list(environmentNames);
  const shell = list(environmentNames.map((name) => `$${name}`));
  const referenceLabel =
    input.expression !== undefined ? "expression" : names.size > 1 ? "references" : "reference";
  const binding = input.expression ?? `the \${secret:...} ${referenceLabel}`;
  const elsewhere =
    input.expression === undefined ? SECRET_BINDING_SITES_SUGGESTION : SECRET_EXPRESSION_SITES_SUGGESTION;
  const service = `services.${path[1]}`;
  const tooling = `tooling.${path[1]}`;
  const event = formatValidationIssuePath(["events", String(path[1]), Number(path[2])]);
  const bindings = (parent: string) => list(environmentNames.map((name) => `${parent}.${name}`));
  const command = secretCommandBinding(path);
  const commandEnv = command === undefined ? undefined : formatValidationIssuePath(command.env);
  const files = list(environmentNames.map((name) => `/run/secrets/${name}`));
  // A reference goes straight into the list; an expression needs a top-level secret to hold it.
  const [declare, grants] =
    input.expression === undefined
      ? [
          "",
          list(
            [...names].map(([reference, name]) =>
              reference === name
                ? `'\${secret:${reference}}'`
                : `an entry with source: '\${secret:${reference}}' and target: ${name}`,
            ),
          ),
        ]
      : [`set ${list(environmentNames.map((name) => `secrets.${name}.content`))} to ${binding} and `, name];
  const buildSecret = `Instead, ${declare}list ${grants} under ${service}.build.secrets.`;
  const buildMount = environmentNames.map((name) => `--mount=type=secret,id=${name}`).join(" ");
  const dockerfileRead = `Then write RUN ${buildMount} in the Dockerfile and read ${files} in that instruction. The value never reaches the image.`;
  const orFile = ` To keep the value out of the environment, ${declare}list ${grants} under ${service}.secrets, then read ${files} instead.`;
  const authoredType = valueAt(input.document, ["services", String(path[1]), "type"], true);
  const candidateType = authoredType === undefined ? input.defaultServiceType : authoredType;
  const type = typeof candidateType === "string" && !candidateType.includes("{{") ? candidateType : undefined;
  const guidance = ((): {
    readonly suggestion: string;
    readonly extra?: string;
  } => {
    if (isServiceDotenvValuePath(path)) {
      const key = String(path[4]);
      return {
        suggestion:
          `Lando never writes secret values into project files. Set services.${String(path[1])}.environment.${key} to ${binding} instead, or write ` +
          "$${secret:...} to keep the text literal.",
      };
    }
    if (isInlineFileContent(path))
      return {
        suggestion: `Declare this text as secrets.<name>.content, which can hold ${input.expression === undefined ? "a secret reference" : "the expression"}, and list <name> under the service's secrets: with the same target.${input.expression === undefined ? " Or write $${secret:...} to keep the text literal." : ""}`,
      };
    switch (site) {
      case undefined:
        return { suggestion: elsewhere };
      case "tooling-var":
        if (commandEnv === undefined) return { suggestion: elsewhere };
        return {
          suggestion: `Set ${bindings(commandEnv)} to ${binding} and write ${shell} in the var command. The var command does not receive the task's env. Set sensitive: true on the var when its output is secret.`,
        };
      case "build-arg":
        return {
          suggestion: `${buildSecret} ${dockerfileRead}`,
          extra: " Build arguments can be recorded in image history.",
        };
      case "build-dockerfile":
        return {
          suggestion: `${buildSecret} ${dockerfileRead}`,
          extra: " Dockerfile instructions can be recorded in image history.",
        };
      case "build-artifact":
      case "build-prepare":
      case "build-app": {
        const command =
          relative.length === 0 ||
          (relative.length === 1 && (relative[0] === "run" || typeof relative[0] === "number")) ||
          (relative.length === 2 && typeof relative[0] === "number" && relative[1] === "run");
        if (!command) return { suggestion: elsewhere };
        if (site === "build-artifact")
          return {
            extra: " Image build steps can be recorded in image history.",
            suggestion: `${buildSecret} Then write ${list(environmentNames.map((name) => `$(cat /run/secrets/${name})`))} in the step. The value never reaches the image.`,
          };
        return {
          suggestion: `Set ${bindings(`${service}.environment`)} to ${binding} and write ${shell} in the step. The step's shell reads it from the container environment.${orFile}`,
        };
      }
      case "tooling-task":
        if (commandEnv === undefined) return { suggestion: elsewhere };
        return {
          suggestion: `Use the object form: set ${tooling}.cmd to this command with ${shell} in place of the ${referenceLabel}, and ${bindings(commandEnv)} to ${binding}. The shell reads it when the task runs.`,
        };
      case "tooling-cmd":
      case "tooling-cmds": {
        if (site === "tooling-cmd" && relative.length > 0)
          return {
            suggestion: `Set ${bindings(`${tooling}.env`)} to ${binding} and read ${name} from the environment in your program, or use a string cmd that reads ${shell}. Array commands run without a shell.`,
          };
        if (commandEnv === undefined) return { suggestion: elsewhere };
        const step = site === "tooling-cmds" && relative[1] === "cmd";
        return {
          suggestion: `Set ${bindings(commandEnv)} to ${binding} and write ${shell} in the command. The shell reads it when the ${step ? "step" : "task"} runs.`,
        };
      }
      case "event-step":
        if (command === undefined || commandEnv === undefined) return { suggestion: elsewhere };
        return {
          suggestion: command.objectForm
            ? `Use the object form: set ${event}.cmd to this command with ${shell} in place of the ${referenceLabel}, and ${bindings(commandEnv)} to ${binding}. The shell reads it when the step runs.`
            : `Set ${bindings(commandEnv)} to ${binding} and write ${shell} in the step's ${path.at(-1) === "defer" ? "deferred command" : "cmd"}.`,
        };
      case "event-lando-command":
        return {
          suggestion:
            "Lando command inputs cannot carry secrets. Move the work into a cmd step with the secret in that step's env.",
        };
      case "healthcheck": {
        const command =
          relative.length === 0 ||
          (relative.length === 1 &&
            (typeof relative[0] === "number" || relative[0] === "command" || relative[0] === "test")) ||
          (relative.length === 2 &&
            (relative[0] === "command" || relative[0] === "test") &&
            typeof relative[1] === "number");
        if (!command) return { suggestion: elsewhere };
        const role = path[2] === "readiness" ? "readiness" : "healthcheck";
        const hostReadiness =
          role === "readiness" &&
          valueAt(input.document, ["services", String(path[1]), "readiness", "target"], true) === "host";
        if (hostReadiness)
          return {
            suggestion: `A host readiness probe runs on the host and receives no Lando secret binding. To use ${name}, keep target: service (the default) and set ${bindings(`${service}.environment`)} to ${binding}, then write ${shell} in the readiness command. A list command runs without a shell, so the program must read ${name} from its environment.`,
          };
        const hostCaveat =
          role === "readiness"
            ? " A readiness probe with target: host runs on the host and receives no secret binding."
            : "";
        return {
          suggestion: `Set ${bindings(`${service}.environment`)} to ${binding} and write ${shell} in a string ${role} command. A list command runs without a shell, so the program must read ${name} from its environment.${orFile}${hostCaveat}`,
        };
      }
      case "schedule-job": {
        const command = relative.length === 0 || (relative.length === 1 && typeof relative[0] === "number");
        if (!command) return { suggestion: elsewhere };
        return {
          suggestion: `Set ${bindings(`${service}.environment`)} to ${binding} and write ${shell} in a string run. A list run executes without a shell, so the program must read ${name} from its environment. The job command is recorded in the sidecar's container configuration, so a secret must not be written in it.`,
        };
      }
      case "service-extra-args":
        return {
          suggestion: `Set ${bindings(`${service}.environment`)} to ${binding} and read ${name} from the environment in your program. extraArgs passes arguments without a shell.`,
        };
      case "service-command": {
        const entry = valueAt(input.document, ["services", String(path[1])], true);
        if (typeof valueAt(input.document, ["services", String(path[1]), "from"], true) === "string")
          return {
            suggestion: `Set ${bindings("environment")} on the parent service named by from to ${binding}. Write ${shell} in a string command, or read ${name} from the environment in your program when using argv.`,
          };
        // A field a derived service cannot declare proves this one is not derived; otherwise it may be.
        const ordinary =
          isPlainRecord(entry) &&
          Object.keys(entry).some((key) => !DERIVED_SERVICE_FIELDS.has(key) && !key.startsWith("x-"));
        const derived = ordinary
          ? ""
          : ` If ${service} sets from, set ${bindings("environment")} on the parent service it names instead.`;
        const compose =
          relative.length === 0
            ? `On type: compose, the string is split into arguments and is not a shell, so write sh -c with ${shell} inside one quoted argument.`
            : `On type: compose, a string command is split into arguments too, so write sh -c with ${shell} inside one quoted argument.`;
        const native =
          relative.length === 0
            ? `Write ${shell} in the command${typeof type === "string" ? ". The service type runs that string as a shell script." : " when the service type runs that string as a shell script."}`
            : `Array commands run without a shell, so read ${name} from the environment in your program, or use a string command that reads ${shell}.`;
        return {
          suggestion: `Set ${bindings(`${service}.environment`)} to ${binding}. ${type === "compose" ? compose : typeof type === "string" ? native : `${native} ${compose}`}${orFile}${derived}`,
        };
      }
      case "service-entrypoint": {
        const native = "A string entrypoint is one program name, not a shell.";
        const compose = `On type: compose it is split into arguments, so use sh -c with ${shell} inside one quoted argument when you need a shell.`;
        return {
          suggestion: `Set ${bindings(`${service}.environment`)} to ${binding} and read ${name} from the environment in your program. ${type === "compose" ? compose : typeof type === "string" ? native : `${native} ${compose}`}`,
        };
      }
      default:
        return site satisfies never;
    }
  })();
  const context = input.context === undefined ? "" : ` in ${input.context}`;
  return {
    message: `Secret references are not supported at ${formatValidationIssuePath(path)}${context}.${guidance.extra ?? ""}`,
    suggestion: guidance.suggestion,
  };
};
