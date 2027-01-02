import * as data from "@actions/expressions/data/index";
import { Effect } from "effect";
import {
  ExpressionLimit,
  type LanguageError,
  type LanguageSource,
  UnavailableContext,
  languageError,
} from "../language/errors.ts";
import { expressionDataFromUnknownSync } from "../language/expressions.ts";
import { PartialDictionary, openExpressionData } from "../language/partial.ts";
import { type NeedFacts, needsData } from "./needs.ts";
import type { Status } from "./status.ts";

export type JsonData =
  | null
  | string
  | number
  | boolean
  | readonly JsonData[]
  | { readonly [key: string]: JsonData };
const secretValues = new WeakMap<AdmittedSecrets, Readonly<Record<string, string>>>();
export class AdmittedSecrets {
  private constructor(values: Readonly<Record<string, string>>) {
    secretValues.set(this, values);
  }
  static admit<E, R>(
    values: Readonly<Record<string, string>>,
    register: (values: readonly string[]) => Effect.Effect<void, E, R>,
    source: LanguageSource = { file: "workflow" },
  ): Effect.Effect<AdmittedSecrets, E | LanguageError, R> {
    return Effect.try({
      try: () => {
        expressionDataFromUnknownSync(values, { limits: { valueNodes: 1000, valueBytes: 65536 } });
        if (Object.values(values).some((value) => typeof value !== "string")) throw new ExpressionLimit();
        return Object.freeze({ ...values });
      },
      catch: () => languageError("expression-limit", source),
    }).pipe(
      Effect.flatMap((copy) =>
        register(Object.values(copy)).pipe(Effect.map(() => new AdmittedSecrets(copy))),
      ),
    );
  }
  toJSON() {
    return "<admitted Actions secrets>";
  }
  toString() {
    return "<admitted Actions secrets>";
  }
  [Symbol.for("nodejs.util.inspect.custom")]() {
    return this.toString();
  }
}
// The host must provide the canonical redactor's registration operation. This does
// not resolve references, authorize secrets, or create a default token.
export const admitSecrets = AdmittedSecrets.admit;
export interface ContextFacts {
  readonly github?: Readonly<Record<string, JsonData>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly vars?: Readonly<Record<string, string>>;
  readonly inputs?: Readonly<Record<string, JsonData>>;
  readonly secrets?: AdmittedSecrets;
  readonly runner?: Readonly<Record<string, JsonData>>;
  readonly job?: Readonly<Record<string, JsonData>>;
  readonly steps?: Readonly<
    Record<
      string,
      {
        readonly outcome?: Status;
        readonly conclusion?: Status;
        readonly outputs?: Readonly<Record<string, string>>;
      }
    >
  >;
  /** Direct dependencies only: GitHub's `needs` holds no ancestor beyond them. */
  readonly needs?: Readonly<Record<string, NeedFacts>>;
  readonly matrix?: Readonly<Record<string, JsonData>>;
  readonly strategy?: Readonly<Record<string, JsonData>>;
  /** Roots whose supplied members are only part of the truth: absent members defer instead of reading as null. */
  readonly open?: readonly ("github" | "vars")[];
}
const workflow = ["github", "inputs", "vars"] as const;
const job = [...workflow, "needs", "strategy", "matrix"] as const;
const step = [...job, "job", "runner", "env", "steps"] as const;
// Field-specific policy follows the official context availability table. Adding a
// new field requires a deliberate row; phase labels alone are not sufficient.
export const policies = {
  "workflow.run-name": workflow,
  "workflow.concurrency": workflow,
  "workflow.env": [...workflow, "secrets"],
  "job.if": [...workflow, "needs"],
  "job.strategy": [...workflow, "needs"],
  "job.name": job,
  "job.runs-on": job,
  "job.concurrency": job,
  "job.container": job,
  "job.environment": job,
  "job.with": job,
  "job.env": [...job, "secrets"],
  "job.defaults.run": [...job, "env"],
  "job.outputs": [...step, "secrets"],
  "job.environment.url": step,
  "job.container.credentials": [...job, "env", "secrets"],
  "job.container.env": [...step.filter((name) => name !== "steps"), "secrets"],
  "job.continue-on-error": job,
  "job.timeout-minutes": job,
  "job.secrets": [...job, "secrets"],
  "step.if": step,
  "step.run": [...step, "secrets"],
  "step.env": [...step, "secrets"],
  "step.with": [...step, "secrets"],
  "step.name": [...step, "secrets"],
  "step.continue-on-error": [...step, "secrets"],
  "step.timeout-minutes": [...step, "secrets"],
  "step.working-directory": [...step, "secrets"],
} as const;
export type ContextSite = keyof typeof policies;
class LazyContext extends data.Dictionary {
  constructor(
    private readonly allowed: readonly string[],
    private readonly valuesByRoot: ReadonlyMap<string, data.ExpressionData>,
  ) {
    super();
  }
  override get(name: string): data.ExpressionData | undefined {
    const normalized = name.toLowerCase();
    if (!this.allowed.includes(normalized)) return undefined;
    const value = this.valuesByRoot.get(normalized);
    if (value === undefined) throw new UnavailableContext(normalized);
    return value;
  }
}
export const createContext = (site: ContextSite, facts: ContextFacts): data.Dictionary => {
  const prototype = Object.getPrototypeOf(facts);
  if (prototype !== Object.prototype && prototype !== null) throw new ExpressionLimit();
  const selected: Record<string, unknown> = Object.create(null);
  for (const root of policies[site]) {
    const descriptor = Object.getOwnPropertyDescriptor(facts, root);
    if (descriptor === undefined) continue;
    if (!("value" in descriptor)) throw new ExpressionLimit();
    if (descriptor.value === undefined) continue;
    if (root === "secrets") {
      const value = secretValues.get(descriptor.value);
      if (value === undefined) throw new ExpressionLimit();
      selected[root] = value;
    } else selected[root] = descriptor.value;
  }
  const converted = expressionDataFromUnknownSync(selected);
  if (!(converted instanceof data.Dictionary)) throw new ExpressionLimit();
  const values = new Map(converted.pairs().map(({ key, value }) => [key, value]));
  if (values.has("needs") && facts.needs !== undefined) values.set("needs", needsData(facts.needs));
  const open = Object.getOwnPropertyDescriptor(facts, "open");
  if (open !== undefined && !("value" in open)) throw new ExpressionLimit();
  const roots: unknown = open?.value;
  if (roots === undefined) return new LazyContext(policies[site], values);
  if (!Array.isArray(roots)) throw new ExpressionLimit();
  expressionDataFromUnknownSync(roots);
  for (const root of new Set(roots)) {
    if (root !== "github" && root !== "vars") throw new ExpressionLimit();
    if (!(policies[site] as readonly string[]).includes(root)) continue;
    const value = values.get(root);
    values.set(
      root,
      value === undefined
        ? new PartialDictionary(new data.Dictionary(), "unlisted", root)
        : openExpressionData(value, root),
    );
  }
  return new LazyContext(policies[site], values);
};
