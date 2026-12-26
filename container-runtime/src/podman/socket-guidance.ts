import type { TaggedErrorJson } from "@lando/sdk/schema";
import { runtimeRemediation } from "../transport-error.ts";

const socketSetup =
  "Ensure your user-installed Podman is running (e.g. `systemctl --user start podman.socket` on Linux). Verify the socket path or `DOCKER_HOST` env.";
const genericDoctorSentence = "Run `lando doctor` for a full diagnostic.";
export const podmanSocketUnavailable = `${socketSetup} ${genericDoctorSentence}`;
export const podmanSocketAccess = `Your user can't open the Podman socket. If \`DOCKER_HOST\` names another user's socket, unset it to use your own, then retry. ${genericDoctorSentence}`;
export const podmanDoctor =
  "Run `lando doctor --provider=podman` to inspect the Podman socket, then retry the failing command.";

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

export const recommendsDoctorCommand = (text: string): boolean => /`lando doctor(?:\s[^`]*)?`/u.test(text);

const hasScopedDoctor = (text: string): boolean => /`lando doctor\s+[^`]+`/u.test(text);

export const isGenericDoctorOnlySentence = (sentence: string): boolean =>
  /`lando doctor`/u.test(sentence) &&
  !hasScopedDoctor(sentence) &&
  !/`[^`]+`/u.test(sentence.replace(/`lando doctor`/gu, ""));

const recommendsScopedDoctor = (text: string, providerId: string): boolean =>
  new RegExp(`\`lando doctor\\s+--provider=${escapeRegex(providerId)}\``, "u").test(text);

const providerIdOf = (item: typeof TaggedErrorJson.Type): string | undefined =>
  typeof item.providerId === "string" && item.providerId.length > 0
    ? item.providerId
    : typeof item.provider === "string" && item.provider.length > 0
      ? item.provider
      : undefined;

/** Split a single-line block into complete sentences without splitting inside backticks or parentheses. */
export const splitGuidanceSentences = (block: string): ReadonlyArray<string> => {
  const trimmed = block.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.includes("\n")) return [trimmed];
  const out: string[] = [];
  let start = 0;
  let inBackticks = false;
  let parenDepth = 0;
  for (let index = 0; index < trimmed.length; index += 1) {
    const ch = trimmed[index];
    if (ch === "`") {
      inBackticks = !inBackticks;
      continue;
    }
    if (!inBackticks) {
      if (ch === "(") {
        parenDepth += 1;
        continue;
      }
      if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
        continue;
      }
    }
    if (!inBackticks && parenDepth === 0 && (ch === "." || ch === "!" || ch === "?")) {
      let next = index + 1;
      if (next < trimmed.length && /\s/u.test(trimmed[next] ?? "")) {
        const sentence = trimmed.slice(start, next).trim();
        if (sentence.length > 0) out.push(sentence);
        while (next < trimmed.length && /\s/u.test(trimmed[next] ?? "")) next += 1;
        start = next;
        index = next - 1;
      }
    }
  }
  const tail = trimmed.slice(start).trim();
  if (tail.length > 0) out.push(tail);
  return out;
};

const trimGenericDoctorSentences = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.includes("\n")) return trimmed === genericDoctorSentence ? "" : text;
  const sentences = splitGuidanceSentences(trimmed);
  const kept = sentences.filter((sentence) => !isGenericDoctorOnlySentence(sentence));
  return kept.length === sentences.length ? text : kept.join(" ");
};

/**
 * Trim overlapping generic doctor guidance across nested provider/transport causes
 * without rewriting distinct provider checks or customized remediations.
 */
export const socketAdvice = (diagnostics: readonly (typeof TaggedErrorJson.Type)[]): string[] => {
  const blocks = diagnostics.map((item) => item.remediation);
  for (const [index, item] of diagnostics.entries()) {
    const providerId = providerIdOf(item);
    if (providerId !== undefined && recommendsScopedDoctor(blocks[index] ?? "", providerId)) {
      for (let parentIndex = 0; parentIndex < index; parentIndex += 1) {
        const parent = diagnostics[parentIndex];
        if (parent === undefined || providerIdOf(parent) !== providerId) continue;
        blocks[parentIndex] = trimGenericDoctorSentences(blocks[parentIndex] ?? "");
      }
    }
    if (
      item._tag === "ContainerTransportError" &&
      item.remediation === runtimeRemediation &&
      blocks.slice(0, index).some((outer) => recommendsDoctorCommand(outer))
    ) {
      blocks[index] = "";
    }
  }
  return blocks;
};
