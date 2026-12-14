import type { LandofileShape, ValidationIssue, ValidationIssuePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { LandofileProvenance } from "./provenance.ts";
import { getLandofileValueSource, landofileValidationError } from "./validation.ts";

const derivedFields: ReadonlySet<string> = new Set(["from", "command", "restart", "api"]);
const commandSuggestion =
  "Set command to a nonblank shell string or an argv list starting with an executable.";
const parentSuggestion = "Set from to the name of an ordinary service in this app.";

export const validateDerivedServices = (
  file: string,
  services: LandofileShape["services"],
  provenance: LandofileProvenance,
) => {
  const issues: ValidationIssue[] = [];
  const add = (path: ValidationIssuePath, details: Omit<ValidationIssue, "path" | "source">) => {
    const source = getLandofileValueSource(provenance, path);
    issues.push({ ...details, path, ...(source === undefined ? {} : { source }) });
  };
  for (const [name, service] of Object.entries(services ?? {})) {
    const { from, command } = service;
    if (from === undefined) continue;
    const path = ["services", name];
    for (const key of Object.keys(service)) {
      if (derivedFields.has(key) || key.startsWith("x-")) continue;
      add([...path, key], {
        kind: "unexpected",
        reason: "derived-service.override",
        message: "A derived service cannot override this field.",
        suggestion: "Remove this field or configure it on the parent service instead.",
      });
    }
    if (command === undefined) {
      add([...path, "command"], {
        kind: "missing",
        reason: "derived-service.missing-command",
        message: "A derived service requires its own command.",
        suggestion: commandSuggestion,
      });
    } else {
      const executable = typeof command === "string" ? command : command[0];
      if (executable === undefined || executable.trim() === "")
        add(
          typeof command === "string" || command.length === 0
            ? [...path, "command"]
            : [...path, "command", 0],
          {
            kind: "value",
            reason: "derived-service.blank-command",
            message: "A derived service command cannot be blank or start with a blank executable.",
            suggestion: commandSuggestion,
          },
        );
    }
    const parent = services !== undefined && Object.hasOwn(services, from) ? services[from] : undefined;
    if (from === name) {
      add([...path, "from"], {
        kind: "value",
        reason: "derived-service.self-parent",
        message: "A derived service cannot derive from itself.",
        suggestion: parentSuggestion,
      });
    } else if (parent === undefined) {
      add([...path, "from"], {
        kind: "value",
        reason: "derived-service.missing-parent",
        message: "The parent service does not exist.",
        suggestion: parentSuggestion,
      });
    } else if (parent.from !== undefined) {
      add([...path, "from"], {
        kind: "value",
        reason: "derived-service.derived-parent",
        message: "A derived service cannot be used as a parent.",
        suggestion: parentSuggestion,
      });
    }
  }
  return issues.length === 0
    ? Effect.void
    : Effect.fail(landofileValidationError(file, issues, { documents: provenance.documents }));
};
