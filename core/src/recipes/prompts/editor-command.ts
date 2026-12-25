/**
 * `editor` prompt type execution seam.
 *
 * An `editor` prompt opens the author's `$VISUAL`/`$EDITOR` on a
 * temp-file buffer (seeded with the prompt default), waits for the
 * editor to exit, then reads the edited buffer back and applies the
 * prompt's `validate` (text) rules. The spawner is injectable so the
 * prompt runtime stays unit-testable without launching a real editor,
 * and the runner reports a `no-editor` outcome when neither variable is
 * configured so the runtime can fall back to plain `text` semantics.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EditorRunner } from "@lando/engine/config-write/editor";

export type { EditorRunner } from "@lando/engine/config-write/editor";

export interface EditorSpawnerOptions {
  readonly cmd: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly signal?: AbortSignal;
}

export interface EditorSpawner {
  readonly spawn: (options: EditorSpawnerOptions) => Promise<{ readonly exitCode: number }>;
}

const EDITOR_TERMINATION_GRACE_MS = 1_000;

/**
 * Spawn the editor on inherited stdio, optionally using the prompt terminal
 * for its stdout so the invoking command can keep stdout for its result.
 */
const makeEditorSpawner = (stdoutToStderr: boolean): EditorSpawner => ({
  spawn: async ({ cmd, args, cwd, signal }) => {
    signal?.throwIfAborted();
    const proc = Bun.spawn({
      cmd: [cmd, ...args],
      cwd,
      stdin: "inherit",
      stdout: stdoutToStderr ? 2 : "inherit",
      stderr: "inherit",
    });
    const running = () => proc.exitCode === null && proc.signalCode === null;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      if (!running()) return;
      // Give the editor a chance to restore its own terminal state.
      proc.kill("SIGTERM");
      escalation = setTimeout(() => {
        if (running()) proc.kill("SIGKILL");
      }, EDITOR_TERMINATION_GRACE_MS);
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return { exitCode: await proc.exited };
    } finally {
      signal?.removeEventListener("abort", abort);
      clearTimeout(escalation);
    }
  },
});

/**
 * Resolve the editor command argv-precisely from `$VISUAL` then
 * `$EDITOR`. The variable may carry arguments (e.g. `code --wait`) and
 * shell-style quotes around command paths/args. Returns `undefined`
 * when neither variable is set to a non-empty value, or when the
 * configured command is not parseable.
 */
export const resolveEditorCommand = (
  env: Readonly<Record<string, string | undefined>>,
): { readonly cmd: string; readonly args: ReadonlyArray<string> } | undefined => {
  const raw = (env.VISUAL ?? "").trim() === "" ? (env.EDITOR ?? "").trim() : (env.VISUAL ?? "").trim();
  if (raw === "") return undefined;
  const parts = parseShellWords(raw);
  if (parts === undefined) return undefined;
  const [cmd, ...args] = parts;
  if (cmd === undefined) return undefined;
  return { cmd, args };
};

const parseShellWords = (raw: string): ReadonlyArray<string> | undefined => {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let hasToken = false;

  for (const char of raw) {
    if (escaped) {
      current += char;
      hasToken = true;
      escaped = false;
      continue;
    }

    if (char === "\\" && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }

    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
        hasToken = true;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      hasToken = true;
      continue;
    }

    if (/\s/.test(char)) {
      if (hasToken) {
        words.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }

    current += char;
    hasToken = true;
  }

  if (escaped || quote !== undefined) return undefined;
  if (hasToken) words.push(current);
  return words;
};

const describeCause = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const sanitizeName = (name: string): string => name.replace(/[^a-zA-Z0-9._-]/g, "_") || "prompt";

export interface DefaultEditorRunnerOptions {
  readonly spawner?: EditorSpawner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly beforeSpawn?: () => Promise<void>;
  readonly stdoutToStderr?: boolean;
  /** Override the temp-directory root (tests). */
  readonly tmpRoot?: string;
}

/**
 * Build the production editor runner. Resolves `$VISUAL`/`$EDITOR`,
 * writes a temp-file buffer, spawns the editor through the (injectable)
 * spawner, reads the edited buffer back, and always removes the temp
 * file. Reports `no-editor` when no editor is configured.
 */
export const createDefaultEditorRunner = (options: DefaultEditorRunnerOptions = {}): EditorRunner => {
  const spawner = options.spawner ?? makeEditorSpawner(options.stdoutToStderr ?? false);
  const env = options.env ?? process.env;
  return async ({ name, content, cwd, signal }) => {
    const editor = resolveEditorCommand(env);
    if (editor === undefined) return { kind: "no-editor" };
    const dir = await mkdtemp(join(options.tmpRoot ?? tmpdir(), "lando-editor-"));
    try {
      const file = join(dir, `${sanitizeName(name)}.txt`);
      try {
        await writeFile(file, content, "utf8");
      } catch (cause) {
        return { kind: "failed", reason: `editor buffer could not be written: ${describeCause(cause)}` };
      }
      let result: Awaited<ReturnType<EditorSpawner["spawn"]>>;
      try {
        if (options.beforeSpawn !== undefined) await options.beforeSpawn();
        signal?.throwIfAborted();
        result = await spawner.spawn({
          cmd: editor.cmd,
          args: [...editor.args, file],
          cwd,
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (cause) {
        return { kind: "failed", reason: `editor failed to run: ${describeCause(cause)}` };
      }
      if (result.exitCode !== 0) {
        return {
          kind: "failed",
          reason: `editor exited with code ${String(result.exitCode)}`,
          exitCode: result.exitCode,
        };
      }
      let edited: string;
      try {
        edited = await readFile(file, "utf8");
      } catch (cause) {
        return { kind: "failed", reason: `editor output could not be read: ${describeCause(cause)}` };
      }
      return { kind: "edited", content: edited };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
};
