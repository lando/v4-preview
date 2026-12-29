import { type InvocationProgram, sitesUnder } from "@lando/landofile/compiled-sites";
import { readsServices } from "@lando/landofile/environment-dependencies";
import { type AuthoredOrigin, provenanceOf } from "@lando/landofile/provenance";
import { type ValueOrigins, isPlainRecord, valueOriginAt } from "@lando/sdk/landofile";
import type { AppPlan, ToolingTaskShape } from "@lando/sdk/schema";
import { effectiveToolingForPlan, toolingTaskSetForPlan } from "../planner/effective-tooling.ts";
import { shownSitesForPlan } from "../planner/invocation-authority.ts";
import { projectReads, referencesIn, secretUses } from "./environment-exposure.ts";
import { reviewedInput } from "./exposure.ts";
import { atPath } from "./exposure-facts.ts";

const textsOf = (value: unknown): readonly string[] =>
  typeof value === "string"
    ? [value]
    : Array.isArray(value) || isPlainRecord(value)
      ? Object.values(value).flatMap(textsOf)
      : [];

const filesOf = ({ source, children }: ValueOrigins<AuthoredOrigin>): readonly string[] => [
  source.file,
  ...[...children.values()].flatMap(filesOf),
];

/**
 * Whether the container task or event step at `path` can hold a value from the user's environment or a
 * secret store, so whether it needs the approvals of all that the project reads there. `own` is what a run
 * has of the task when that isn't what the plan says. A plan that a provider recorded has its interpolated
 * values already, so there only the secret references count.
 */
export const holdsUserValues = (
  plan: AppPlan,
  path: readonly ["tooling", string] | readonly ["events", string, number],
  own?: { readonly task: ToolingTaskShape; readonly sites: InvocationProgram },
): boolean => {
  const [section, name, index] = path;
  const tasks =
    section === "tooling" ? [effectiveToolingForPlan(plan)?.[name], own?.task].filter((task) => task) : [];
  const step = Object.entries(plan.events ?? {})
    .find(([event]) => section === "events" && event === name)?.[1]
    .find(({ source, sourceIndex }) => source === "project" && sourceIndex === index)?.step;
  const sites = [...sitesUnder(shownSitesForPlan(plan), path), ...(own?.sites ?? [])];
  if (referencesIn([tasks, step, sites.map(({ captures }) => captures)]).length > 0) return true;
  const input = reviewedInput(plan);
  const provenance = provenanceOf(input?.landofile);
  if (input === undefined || provenance === undefined) return false;
  const { document, pendingSites } = input.landofile;
  const { authored, templates } = projectReads(input.landofile);
  const ids = new Set(sites.map(({ id }) => id));
  if (authored.some(({ site }) => ids.has(site.id))) return true;

  // The text of a rendered file no longer shows what its template read.
  const rendered = (files: readonly string[]) => files.some((file) => templates.has(file));
  const origins = (at: readonly (string | number)[]) => filesOf(valueOriginAt(provenance.origins, at));
  if (section === "events" && rendered(origins(path))) return true;
  const task = section === "tooling" ? toolingTaskSetForPlan(plan).provenance[name] : undefined;
  if (
    task !== undefined &&
    rendered(
      [task.origin, ...task.overrides.map(({ origin }) => origin)].flatMap((origin) =>
        origin._tag === "Known" && "file" in origin.source && origin.source.file !== undefined
          ? [origin.source.file]
          : [],
      ),
    )
  )
    return true;

  const fromServices = authored.filter(({ site }) => site.path[0] === "services");
  if (
    [...(provenance.environmentSites ?? []), ...pendingSites].some(
      ({ id, template }) => ids.has(id) && readsServices(template),
    )
  )
    return (
      fromServices.length > 0 ||
      secretUses(input.landofile).some(({ path: [root] }) => root === "services") ||
      rendered(origins(["services"]))
    );
  // A service type writes a service's own values into the tasks it adds, such as a database client.
  if (section !== "tooling" || Object.hasOwn(document.tooling ?? {}, name)) return false;
  if (rendered(origins(["services"]))) return true;
  const added = tasks.flatMap((task) => textsOf([task?.cmd, task?.cmds, task?.env]));
  return fromServices.some(({ site }) => {
    const value = String(atPath(document, site.path) ?? "");
    return (
      value !== "" &&
      added.some(
        (text) => text === value || (text.includes("://") && text.includes(encodeURIComponent(value))),
      )
    );
  });
};
