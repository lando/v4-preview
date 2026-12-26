import { choiceLabel } from "@lando/scaffold/prompt-validation";
import type { PromptAnswer, RecipePrompt, RecipePromptChoice } from "@lando/sdk/schema";
import {
  canOmitAnswer,
  missingAnswer,
  promptDefaultRaw,
  resolveDefault,
  resolveSupplied,
  validationFail,
} from "./answer-resolution.ts";
import { coerceAnswer } from "./coerce.ts";
import { evaluatePromptConstraints, excludedAnswerMessage } from "./constraints.ts";
import {
  PromptCancelledError,
  type PromptChrome,
  type PromptDriver,
  type PromptDriverMode,
  type PromptDriverSession,
  PromptGoBackError,
  type PromptStepContext,
  type PromptStepSummaryItem,
} from "./driver";
import { type EditorRunner, createDefaultEditorRunner } from "./editor-command";
import { runInteractivePrompt } from "./interactive.ts";
import type { PromptIO } from "./io";

export type { PromptAnswer } from "@lando/sdk/schema";
export type PromptAnswers = Readonly<Record<string, PromptAnswer>>;

export interface CollectPromptsOptions {
  readonly prompts: ReadonlyArray<RecipePrompt>;
  readonly answers?: Readonly<Record<string, string>>;
  readonly yes?: boolean;
  readonly nonInteractive?: boolean;
  readonly cwd?: string;
  readonly io?: PromptIO;
  readonly interactiveDriver?: PromptDriver;
  readonly editorRunner?: EditorRunner;
  readonly chrome?: Readonly<Record<string, PromptChrome>>;
  readonly header?: string;
  readonly context?: ReadonlyArray<PromptStepSummaryItem>;
  /** Mark `confirm` prompts in this batch as contextual confirmations (`mode: "confirm"`). */
  readonly contextualConfirm?: boolean;
  /** Earlier non-prompt option answers already resolved before this batch runs. */
  readonly initialResolved?: Readonly<Record<string, PromptAnswer>>;
}

const promptMode = (prompt: RecipePrompt, contextualConfirm: boolean | undefined): PromptDriverMode => {
  if (contextualConfirm === true && prompt.type === "confirm") return "confirm";
  if (prompt.validate?.items !== undefined) return "manual-choice";
  return "normal";
};

/**
 * The driver for every question of the batch, or none. The driver and line input each read stdin,
 * so a batch that line input must ask in part (a declined type/mode, or an omittable select/confirm
 * on a driver without omission support) is asked through line input as a whole.
 */
const batchDriver = (options: CollectPromptsOptions, asks: boolean): PromptDriver | undefined => {
  const driver = options.interactiveDriver;
  if (driver === undefined || !asks || options.io?.isTTY !== true) return driver;
  const answers = options.answers ?? {};
  // An editor question opens its own editor before either reader, so it does not decide.
  const asked = options.prompts.filter(
    (prompt) => !Object.hasOwn(answers, prompt.name) && prompt.type !== "editor",
  );
  const lineOnly = asked.some(
    (prompt) =>
      driver.declines?.(prompt.type, promptMode(prompt, options.contextualConfirm)) === true ||
      (driver.supportsOmission !== true &&
        canOmitAnswer(prompt) &&
        (prompt.type === "select" || prompt.type === "confirm")),
  );
  return lineOnly ? undefined : driver;
};

const choiceValue = (choice: RecipePromptChoice): string | number | boolean =>
  typeof choice === "object" ? choice.value : choice;

const summaryLabelFor = (prompt: RecipePrompt): string => {
  const compact = prompt.message
    .replace(/\s*\([^)]*\)\s*$/u, "")
    .replace(/\?$/u, "")
    .trim();
  return compact === "" ? prompt.name : compact;
};

const labelForChoiceValue = (
  choices: ReadonlyArray<RecipePromptChoice> | undefined,
  value: unknown,
): string => {
  const match = choices?.find((choice) => choiceValue(choice) === value);
  return match === undefined ? String(value) : choiceLabel(match);
};

const formatAnswerSummary = (prompt: RecipePrompt, answer: PromptAnswer | undefined): string => {
  if (answer === undefined) return "Skipped";
  if (prompt.type === "confirm") return answer === true ? "Yes" : "No";
  if (prompt.type === "select") return labelForChoiceValue(prompt.choices, answer);
  if (prompt.type === "multiselect" && Array.isArray(answer)) {
    return answer.length === 0
      ? "None"
      : answer.map((item) => labelForChoiceValue(prompt.choices, item)).join(", ");
  }
  return String(answer);
};

const rawSeedForAnswer = (answer: PromptAnswer | undefined): string | undefined => {
  if (answer === undefined) return undefined;
  return Array.isArray(answer) ? answer.map(String).join(",") : String(answer);
};

const usablePreviousSeed = (prompt: RecipePrompt, seed: string | undefined): string | undefined => {
  if (seed === undefined || prompt.choices === undefined) return seed;
  if (prompt.type === "select") {
    const valid = prompt.choices.some(
      (choice) => String(choiceValue(choice)) === seed || choiceLabel(choice) === seed,
    );
    return valid ? seed : undefined;
  }
  if (prompt.type === "multiselect") {
    if (seed === "") return seed;
    const kept = seed
      .split(",")
      .map((item) => item.trim())
      .filter((item) =>
        prompt.choices?.some(
          (choice) => String(choiceValue(choice)) === item || choiceLabel(choice) === item,
        ),
      );
    return kept.length === 0 ? undefined : kept.join(",");
  }
  return seed;
};

export const collectPrompts = async (options: CollectPromptsOptions): Promise<PromptAnswers> => {
  const { prompts, answers = {}, yes = false, nonInteractive = false, cwd = process.cwd(), io } = options;
  const interactive = !nonInteractive && io !== undefined;
  const editorRunner = options.editorRunner ?? createDefaultEditorRunner();
  const driver = batchDriver(options, interactive && !yes);
  const interactiveIndices =
    interactive && !yes
      ? prompts.flatMap((prompt, index) => (Object.hasOwn(answers, prompt.name) ? [] : [index]))
      : [];
  const interactivePosition = new Map(
    interactiveIndices.map((promptIndex, position) => [promptIndex, position + 1]),
  );
  const showWizardStep =
    driver !== undefined &&
    (interactiveIndices.length > 1 || options.header !== undefined || (options.context?.length ?? 0) > 0);

  let activeSession: PromptDriverSession | undefined;
  let driverDisabled = false;
  const closeSession = async (): Promise<void> => {
    if (activeSession === undefined) return;
    const session = activeSession;
    activeSession = undefined;
    await session.close();
  };
  const stepDriver: PromptDriver | undefined =
    driver === undefined
      ? undefined
      : {
          ...(driver.declines === undefined ? {} : { declines: driver.declines }),
          ...(driver.supportsOmission === true ? { supportsOmission: true } : {}),
          readRaw: async (request, signal) => {
            if (driverDisabled) throw new Error("Prompt driver disabled for the remainder of this batch.");
            try {
              if (driver.openSession === undefined) {
                return await driver.readRaw(request, signal);
              }
              activeSession ??= await driver.openSession(signal);
              return await activeSession.readRaw(request, signal);
            } catch (cause) {
              if (!(cause instanceof PromptGoBackError) && !(cause instanceof PromptCancelledError)) {
                // Once line input reads stdin for this batch, do not reopen the driver on later steps.
                driverDisabled = true;
                await closeSession().catch(() => undefined);
              }
              throw cause;
            }
          },
        };

  const resolved = new Map<string, PromptAnswer>(Object.entries(options.initialResolved ?? {}));
  const visitedOrder: number[] = [];
  const previousSeeds = new Map<string, string | undefined>();
  const summaryByIndex = new Map<number, PromptStepSummaryItem>();
  let cursor = 0;

  try {
    while (cursor < prompts.length) {
      const prompt = prompts[cursor] as RecipePrompt;
      const supplied = Object.hasOwn(answers, prompt.name) ? answers[prompt.name] : undefined;
      const evaluated = evaluatePromptConstraints(prompt, Object.fromEntries(resolved));
      if (evaluated.kind === "empty") {
        throw validationFail(
          prompt,
          "No choices remain compatible with earlier answers.",
          "Choose a different earlier option.",
        );
      }
      if (evaluated.kind === "invalid") {
        throw validationFail(prompt, evaluated.message, "Fix the recipe option constraint condition.");
      }
      const { prompt: effectivePrompt, excluded } = evaluated;
      if (supplied === undefined && canOmitAnswer(effectivePrompt) && (yes || !interactive)) {
        resolved.delete(effectivePrompt.name);
        cursor += 1;
        continue;
      }
      if (supplied !== undefined) {
        if (excluded.size > 0) {
          const original = await coerceAnswer(prompt, supplied, cwd);
          if (original.ok) {
            const constraintMessage = excludedAnswerMessage(original.value, excluded);
            if (constraintMessage !== undefined) {
              throw validationFail(effectivePrompt, constraintMessage, constraintMessage);
            }
          }
        }
        resolved.set(effectivePrompt.name, await resolveSupplied(effectivePrompt, supplied, cwd));
        cursor += 1;
        continue;
      }
      const def = promptDefaultRaw(effectivePrompt);
      if (yes || !interactive || io === undefined) {
        if (def.hasDefault) {
          resolved.set(effectivePrompt.name, await resolveDefault(effectivePrompt, def.raw, cwd));
          cursor += 1;
          continue;
        }
        throw missingAnswer(effectivePrompt);
      }

      if (effectivePrompt.type === "editor" && io.isTTY) {
        await closeSession();
      }
      const position = interactivePosition.get(cursor) ?? 1;
      const step: PromptStepContext | undefined = !showWizardStep
        ? undefined
        : {
            index: position,
            total: Math.max(interactiveIndices.length, position),
            canGoBack: visitedOrder.length > 0,
            ...(options.header === undefined ? {} : { header: options.header }),
            summary: [
              ...(options.context ?? []),
              ...visitedOrder.flatMap((idx) => {
                const item = summaryByIndex.get(idx);
                return item === undefined ? [] : [item];
              }),
            ],
          };
      const initialRaw = usablePreviousSeed(effectivePrompt, previousSeeds.get(effectivePrompt.name));
      const mode = promptMode(effectivePrompt, options.contextualConfirm);
      try {
        const answer = await runInteractivePrompt(effectivePrompt, {
          io,
          cwd,
          driver: driverDisabled ? undefined : stepDriver,
          editorRunner,
          chrome: options.chrome?.[effectivePrompt.name],
          mode,
          ...(initialRaw === undefined ? {} : { initialRaw }),
          ...(step === undefined ? {} : { step }),
        });
        if (answer !== undefined) resolved.set(effectivePrompt.name, answer);
        else resolved.delete(effectivePrompt.name);
        if (effectivePrompt.type !== "secret") {
          previousSeeds.set(effectivePrompt.name, rawSeedForAnswer(answer));
          summaryByIndex.set(cursor, {
            label: summaryLabelFor(effectivePrompt),
            value: formatAnswerSummary(effectivePrompt, answer),
          });
        }
        visitedOrder.push(cursor);
        cursor += 1;
      } catch (cause) {
        if (!(cause instanceof PromptGoBackError)) throw cause;
        const backTo = visitedOrder.pop();
        if (backTo === undefined) continue;
        for (let idx = backTo; idx < prompts.length; idx += 1) {
          const target = prompts[idx];
          if (target !== undefined) resolved.delete(target.name);
          summaryByIndex.delete(idx);
        }
        cursor = backTo;
      }
    }
  } finally {
    await closeSession();
  }
  const initialNames = new Set(Object.keys(options.initialResolved ?? {}));
  const promptNames = new Set(prompts.map(({ name }) => name));
  return Object.fromEntries(
    [...resolved.entries()].filter(([name]) => promptNames.has(name) || !initialNames.has(name)),
  );
};

export const parseAnswerFlags = (raw: ReadonlyArray<string>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const entry of raw) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    if (key === "") continue;
    Object.defineProperty(out, key, {
      value: entry.slice(eq + 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
};
