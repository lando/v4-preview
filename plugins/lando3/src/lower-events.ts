/**
 * Lando 3 `events:` as Lando 4 event steps.
 *
 * Lando 4 validates event names against its lifecycle and the app's
 * effective tooling, so an event Lando 3 would never have fired is dropped
 * rather than emitted. Bracket steps inherit the task's service when possible;
 * otherwise bare Lando 3 commands explicitly name the app's
 * default service, preferring an API-3 `appserver` to other authored services.
 */
import { isLegacyTagged } from "@lando/sdk/landofile";
import type { ClaimReporter } from "./claims.ts";
import { equal } from "./layer-delta-values.ts";
import type { LoweredTask } from "./lower-tooling.ts";
import { type V4Wire, hasPlainObjectPrototype } from "./lowering-contract.ts";
import { type Report, lowerText } from "./lowering-report.ts";

const LIFECYCLE = new Set(
  ["init", "start", "stop", "restart", "rebuild", "destroy"].flatMap((event) => [
    `pre-${event}`,
    `post-${event}`,
  ]),
);

// Lando 3 started a stopped service to run an event command. Lando 4 event steps never start one:
// in these events the step runs in a one-off container of the service instead.
const ONE_OFF_EVENTS = new Set(["pre-start", "post-stop"]);
const TEARDOWN_PRE_EVENTS = new Set(["pre-stop", "pre-restart", "pre-rebuild", "pre-destroy"]);

/** Fields a converted container step needs in its lifecycle event, after reporting the change. */
const lifecycleStepFields = (
  event: string,
  service: string,
  path: ReadonlyArray<string | number>,
  report: Report,
): { readonly ephemeral?: true } => {
  if (ONE_OFF_EVENTS.has(event)) {
    report(
      "needs-review",
      path,
      `Lando 3 started ${service} to run this command; Lando 4 runs it in a one-off container of ${service} (ephemeral: true), with the same image, mounts, environment, and user, but without ${service}'s own process or its peers.`,
      `If the command needs a running ${service} or another service, such as a database, move it to ${event === "pre-start" ? "post-start" : "pre-stop"}.`,
    );
    return { ephemeral: true };
  }
  if (event === "post-destroy") {
    report(
      "needs-review",
      path,
      `Lando 3 started ${service} to run this command; Lando 4 runs post-destroy after removing ${service}, so the step fails.`,
      `Move the command to pre-destroy, or set service: ":host" if it does not need the container.`,
    );
  } else if (TEARDOWN_PRE_EVENTS.has(event)) {
    report(
      "needs-review",
      path,
      `Lando 3 started ${service} to run this command; Lando 4 skips the step with a warning when ${service} is not running.`,
      `Start the app before ${event.slice(4)} when this step must run, or set service: ":host" if it does not need the container.`,
    );
  }
  return {};
};

export interface EventLoweringInput {
  readonly services: unknown;
  /** The first legacy claim, or the established primary of a non-recipe app. */
  readonly primary: string | undefined;
  /** Services a recipe contributes; Lando 3 put them ahead of authored services. */
  readonly recipeServices: ReadonlyArray<string>;
  /** Tasks converted from this document. */
  readonly tasks: ReadonlyMap<string, LoweredTask>;
  /** Tasks another layer or the recipe already defines. */
  readonly inheritedTools: ReadonlySet<string>;
  /** Steps the converted files below already run. */
  readonly below: V4Wire;
}

/** Where Lando 3 ran a command that names no service. */
export const defaultEventService = ({ services, primary, recipeServices }: EventLoweringInput): string => {
  const authored = hasPlainObjectPrototype(services)
    ? Object.entries(services).filter((entry): entry is [string, Record<string, unknown>] =>
        hasPlainObjectPrototype(entry[1]),
      )
    : [];
  const api3Services = authored.filter(([, service]) => (service.api ?? 3) === 3);
  const api3Appserver = api3Services.find(
    ([name, service]) => name === "appserver" && service.type !== "compose",
  );
  if (api3Appserver !== undefined || recipeServices.includes("appserver")) return "appserver";
  if (primary !== undefined) return primary;
  const recipe = recipeServices[0];
  if (recipe !== undefined) return recipe;
  const api3 = api3Services.find(([, service]) => service.type !== "compose");
  if (api3 !== undefined) return api3[0];
  return api3Services.find(([name]) => name === "appserver")?.[0] ?? api3Services[0]?.[0] ?? "appserver";
};

const commandText = (value: unknown, path: ReadonlyArray<string | number>, report: Report) =>
  lowerText(
    Array.isArray(value) && value.every((part) => typeof part === "string") ? value.join(" ") : value,
    path,
    report,
  );

export const lowerEvents = (
  value: unknown,
  input: EventLoweringInput,
  { cursor, report }: ClaimReporter,
  reportUnbracketed: Report,
): V4Wire => {
  const events: Record<string, unknown> = {};
  cursor.take(["events"]);
  if (!hasPlainObjectPrototype(value) || isLegacyTagged(value)) {
    if (value !== undefined)
      report(
        "dropped",
        ["events"],
        "Events must be an inline mapping.",
        "List commands under each event name.",
      );
    return events;
  }
  const appDefault = defaultEventService(input);
  for (const [event, steps] of Object.entries(value)) {
    const path = ["events", event];
    const tool = /^(?:pre|post)-(.+)$/u.exec(event)?.[1];
    const lifecycle = LIFECYCLE.has(event);
    const bracketed =
      !lifecycle && tool !== undefined && (input.tasks.has(tool) || input.inheritedTools.has(tool));
    if (!lifecycle && !bracketed) {
      cursor.mapTo(path);
      const database = tool === "db-import" || tool === "db-export" ? tool.replace("-", ":") : undefined;
      if (database !== undefined) {
        reportUnbracketed(
          "dropped",
          path,
          `Lando 4 runs no app steps around lando ${database}, so ${event} can't be converted.`,
          `Put these commands in a tooling task, and run it ${event.startsWith("pre-") ? "before" : "after"} lando ${database}.`,
        );
        continue;
      }
      reportUnbracketed(
        "dropped",
        path,
        `${event} is not a Lando 4 lifecycle event and brackets no tooling task in this app, so Lando 4 would reject it.`,
        "Move these commands into a tooling task, or attach them to a lifecycle event.",
      );
      continue;
    }
    if (!Array.isArray(steps)) {
      report(
        "unsupported",
        path,
        "An event must be a list of commands.",
        "Rewrite the event as a list before converting.",
      );
      continue;
    }
    cursor.take(path);
    if (bracketed || tool === "restart") {
      report(
        "rewritten",
        path,
        bracketed ? `${event} runs around the ${tool} tooling task.` : `${event} runs around lando restart.`,
        "Review the event's commands and their order.",
      );
    }
    const taskService = bracketed ? input.tasks.get(tool)?.service : undefined;
    const inheritsTaskService = bracketed && (taskService !== undefined || input.inheritedTools.has(tool));
    // Lando 3 joined the lists of every file and kept one of two equal strings. Here the last list wins.
    const below: readonly unknown[] = Array.isArray(input.below[event]) ? input.below[event] : [];
    const lowered: unknown[] = [...below];
    const add = (step: Record<string, unknown>) => {
      if (!below.some((other) => equal(other, step))) lowered.push(step);
    };
    steps.forEach((step: unknown, index) => {
      const stepPath = [...path, index];
      if (hasPlainObjectPrototype(step) && !isLegacyTagged(step)) {
        const [[service, command] = [], ...extra] = Object.entries(step);
        const cmd = service === undefined ? undefined : commandText(command, [...stepPath, service], report);
        if (service === undefined || typeof cmd !== "string") {
          if (cmd !== null) {
            report(
              "unsupported",
              stepPath,
              "A {service: command} step must map one service to one command.",
              "Rewrite the step as one command string before converting.",
            );
          }
          cursor.mapTo(stepPath);
          return;
        }
        cursor.mapTo([...stepPath, service]);
        for (const [ignored] of extra) {
          report(
            "dropped",
            [...stepPath, ignored],
            "Lando 3 ran only the first service of a {service: command} step and ignored this one.",
            "Add a separate step for this service if it should run.",
          );
        }
        lowered.push({
          cmd,
          service,
          ...(lifecycle ? lifecycleStepFields(event, service, stepPath, report) : {}),
        });
        return;
      }
      const cmd = lowerText(step, stepPath, report);
      if (typeof cmd !== "string") {
        if (cmd === undefined) {
          report(
            "unsupported",
            stepPath,
            "An event step must be a command string or a {service: command} entry.",
            "Rewrite the step as a command string before converting.",
          );
        }
        return;
      }
      cursor.take(stepPath);
      if (inheritsTaskService) {
        add({ cmd });
        return;
      }
      report(
        "generated",
        stepPath,
        `Lando 3 ran this command in ${appDefault}; the step now names that service.`,
        "Review the service this step runs in.",
      );
      add({
        cmd,
        service: appDefault,
        ...(lifecycle ? lifecycleStepFields(event, appDefault, stepPath, report) : {}),
      });
    });
    if (lowered.length > 0) events[event] = lowered;
  }
  return events;
};
