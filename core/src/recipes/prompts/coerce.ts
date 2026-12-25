import { access } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import {
  type CoerceResult,
  resolveMultiSelection,
  resolveSelection,
  validateConfirm,
  validateNumber,
  validateText,
} from "@lando/scaffold/prompt-validation";
import type { RecipePrompt } from "@lando/sdk/schema";

const validatePath = async (prompt: RecipePrompt, raw: string, cwd: string): Promise<CoerceResult> => {
  if (raw.trim() === "" && prompt.validate?.valueType !== "string")
    return { ok: false, issue: "a path is required" };
  const text = validateText(prompt, raw);
  if (!text.ok) return text;
  const absolute = resolvePath(cwd, raw);
  if (prompt.validate?.exists === true) {
    try {
      await access(absolute);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { ok: false, issue: `path does not exist: ${absolute}` };
    }
  }
  return { ok: true, value: prompt.validate?.valueType === "string" ? raw : absolute };
};

export const coerceAnswer = async (prompt: RecipePrompt, raw: string, cwd: string): Promise<CoerceResult> => {
  let result: CoerceResult;
  switch (prompt.type) {
    case "text":
    case "secret":
    case "editor":
      result = validateText(prompt, raw);
      break;
    case "number":
      result = validateNumber(prompt, raw);
      break;
    case "confirm":
      result = validateConfirm(raw);
      break;
    case "select":
      result = resolveSelection(prompt, raw);
      break;
    case "multiselect":
      result = resolveMultiSelection(prompt, raw);
      break;
    case "path":
      result = await validatePath(prompt, raw, cwd);
      break;
    default:
      return prompt.type satisfies never;
  }
  return !result.ok && prompt.validate?.message !== undefined
    ? { ok: false, issue: prompt.validate.message }
    : result;
};
