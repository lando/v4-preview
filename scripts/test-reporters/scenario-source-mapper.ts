#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { parseSourceHeader } from "../guides/source-map.ts";

const GENERATED_GUIDE_SEGMENT = "/test/scenarios/generated/guides/";
const STACK_FRAME_RE = /^(?<indent>\s+at\s+)(?:.+? \()?(?<target>.+?\.ts):(?<line>\d+):(?<column>\d+)\)?$/;

interface RewriteOptions {
  readonly repoRoot?: string;
  readonly disabled?: boolean;
  readonly generatedRoot?: string;
}

interface SourceHeaders {
  readonly sourcePath: string | null;
  readonly sourceLine: number | null;
  readonly guideId: string | null;
  readonly scenarioId: string | null;
}

interface MappedFrame extends SourceHeaders {
  readonly originalLine: string;
  readonly prefix: string;
  readonly sourceFrame: string | null;
  readonly generatedFrame: string;
  readonly warningFrame: string | null;
  readonly rerunCommand: string | null;
}

interface FailureAnnotation {
  readonly key: string;
  readonly sourcePath: string;
  readonly sourceLine: number;
  readonly title: string;
  readonly message: string;
}

const normalizePath = (path: string): string => path.replaceAll("\\", "/");

const stripFileUrl = (target: string): string =>
  target.startsWith("file://") ? new URL(target).pathname : target;

const resolveFramePath = (target: string, repoRoot: string): string => {
  const path = stripFileUrl(target);
  if (path.startsWith("/")) return path;
  return resolve(repoRoot, path);
};

const sourceHeadersForFrame = (
  lines: readonly string[],
  line: number,
  caseLines: ReadonlyMap<string, number[]>,
): SourceHeaders => {
  const header = (prefix: string) =>
    lines
      .find((text) => text.startsWith(prefix))
      ?.slice(prefix.length)
      .trim();
  let source: ReturnType<typeof parseSourceHeader>;
  let scenarioId: string | undefined;
  for (let index = Math.min(line, lines.length) - 1; index >= 0; index--) {
    const text = lines[index] ?? "";
    source ??= parseSourceHeader(text);
    scenarioId ??= text.match(/^\s*\/\/ @scenario: (.+)$/)?.[1]?.trim();
    if (source && scenarioId) break;
  }
  const sourcePath = source?.path ?? null;
  const start = source?.line ?? null;
  const end = Number(header("// @source-end: "));
  const frames = sourcePath ? caseLines.get(sourcePath) : undefined;
  // Prefer an assertion inside this case. A named callback may live outside its declaration.
  const actual = frames?.find((n) => start !== null && n >= start && n <= end) ?? frames?.[0];
  return {
    sourcePath,
    sourceLine: actual ?? start,
    guideId: header("// @guide: ") ?? null,
    scenarioId: scenarioId ?? null,
  };
};

const formatGeneratedPath = (filePath: string, repoRoot: string): string =>
  normalizePath(relative(repoRoot, filePath));

const missingHeaderNames = (headers: SourceHeaders): ReadonlyArray<string> => {
  const missing: string[] = [];
  if (headers.sourcePath === null || headers.sourceLine === null) missing.push("@source");
  if (headers.scenarioId === null) missing.push("@scenario");
  if (headers.guideId === null) missing.push("guideId");
  return missing;
};

const rerunCommandForHeaders = (headers: SourceHeaders): string | null => {
  if (headers.guideId === null) return null;
  if (headers.sourcePath !== null && headers.sourceLine !== null && headers.scenarioId !== null) {
    return `bun run docs:scenario ${headers.guideId} --scenario ${headers.scenarioId}`;
  }
  return `bun run docs:scenario ${headers.guideId}`;
};

const escapeAnnotationMessage = (value: string): string =>
  value.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

const escapeAnnotationProperty = (value: string): string =>
  escapeAnnotationMessage(value).replaceAll(",", "%2C").replaceAll(":", "%3A");

const annotationTitleForHeaders = (headers: SourceHeaders): string => {
  const parts = [headers.guideId, headers.scenarioId].filter((part): part is string => part !== null);
  return parts.length === 0 ? "guide-scenario" : parts.join(":");
};

const annotationLine = (annotation: FailureAnnotation): string =>
  `::error file=${escapeAnnotationProperty(annotation.sourcePath)},line=${escapeAnnotationProperty(String(annotation.sourceLine))},title=${escapeAnnotationProperty(annotation.title)}::${escapeAnnotationMessage(annotation.message)}`;

const mapStackLine = (
  line: string,
  repoRoot: string,
  generatedRoot: string | undefined,
  files: Map<string, readonly string[]>,
  caseLines: Map<string, number[]>,
): MappedFrame | null => {
  const match = line.match(STACK_FRAME_RE);
  const target = match?.groups?.target;
  const rawLine = match?.groups?.line;
  const rawColumn = match?.groups?.column;
  const indent = match?.groups?.indent;
  if (target === undefined || rawLine === undefined || rawColumn === undefined || indent === undefined)
    return null;

  const filePath = resolveFramePath(target, repoRoot);
  if (filePath.endsWith(".cases.ts")) {
    const path = normalizePath(relative(repoRoot, filePath));
    const frames = caseLines.get(path) ?? [];
    frames.push(Number(rawLine));
    caseLines.set(path, frames);
    return null;
  }
  const normalizedFilePath = normalizePath(filePath);
  const isGeneratedGuide =
    generatedRoot === undefined
      ? normalizedFilePath.includes(GENERATED_GUIDE_SEGMENT)
      : normalizedFilePath.startsWith([normalizePath(resolve(generatedRoot)), ""].join("/"));
  if (!isGeneratedGuide) return null;

  const generatedLine = Number.parseInt(rawLine, 10);
  let lines = files.get(filePath);
  if (!lines) {
    try {
      lines = readFileSync(filePath, "utf8").split("\n");
      files.set(filePath, lines);
    } catch {
      return null;
    }
  }
  const headers = sourceHeadersForFrame(lines, generatedLine, caseLines);
  const missing = missingHeaderNames(headers);
  const sourceFrame =
    headers.sourcePath === null || headers.sourceLine === null
      ? null
      : `${indent}${headers.sourcePath}:${headers.sourceLine}`;

  return {
    originalLine: line,
    prefix:
      headers.guideId !== null && headers.scenarioId !== null
        ? `[${headers.guideId}:${headers.scenarioId}]`
        : "",
    ...headers,
    sourceFrame,
    generatedFrame: `${indent.replace(/at\s+$/, "")}Generated: ${formatGeneratedPath(filePath, repoRoot)}:${rawLine}:${rawColumn}`,
    warningFrame:
      missing.length === 0
        ? null
        : `${indent.replace(/at\s+$/, "")}GuideSourceMapWarning: missing ${missing.join(", ")} header; using fallback re-run command`,
    rerunCommand: rerunCommandForHeaders(headers),
  };
};

const shouldPrefixFailureLine = (line: string): boolean =>
  line.startsWith("error: ") ||
  /^(?:\([^)]+Failure\) )?[\w.]*Error: /.test(line) ||
  /^\w+Failure: /.test(line);

const failureMessageForFrame = (
  lines: ReadonlyArray<string>,
  failureLineIndex: number,
  frameLineIndex: number,
): string => {
  const messageLines: string[] = [];
  for (let index = failureLineIndex; index < frameLineIndex; index += 1) {
    const line = lines[index] as string;
    if (/^\s+at\s+/.test(line)) break;
    messageLines.push(line);
  }
  return messageLines.join("\n").trim() || lines[failureLineIndex] || "Guide scenario failed";
};

const annotationForFrame = (
  frame: MappedFrame,
  lines: ReadonlyArray<string>,
  failureLineIndex: number,
  frameLineIndex: number,
): FailureAnnotation | null => {
  if (frame.sourcePath === null || frame.sourceLine === null) return null;
  const title = annotationTitleForHeaders(frame);
  return {
    key: `${title}:${frame.sourceLine}`,
    sourcePath: frame.sourcePath,
    sourceLine: frame.sourceLine,
    title,
    message: failureMessageForFrame(lines, failureLineIndex, frameLineIndex),
  };
};

export const rewriteScenarioSourceMappedOutput = (output: string, options: RewriteOptions = {}): string => {
  const repoRoot = resolve(options.repoRoot ?? process.cwd());
  if (options.disabled || process.env.LANDO_DISABLE_GUIDE_SOURCE_MAPPER === "1") return output;

  const lines = output.split("\n");
  const mapped = new Map<number, MappedFrame>();
  // A watcher can regenerate the same path between reporting passes.
  const files = new Map<string, readonly string[]>();
  const caseLines = new Map<string, number[]>();
  for (const [index, line] of lines.entries()) {
    if (shouldPrefixFailureLine(line) || line.startsWith("(fail) ")) caseLines.clear();
    const frame = mapStackLine(line, repoRoot, options.generatedRoot, files, caseLines);
    if (frame !== null) mapped.set(index, frame);
  }
  if (mapped.size === 0) return output;

  const prefixByLineIndex = new Map<number, string>();
  const annotations = new Map<string, FailureAnnotation>();
  let pendingFailureLineIndex: number | undefined;
  for (const [index, line] of lines.entries()) {
    if (shouldPrefixFailureLine(line)) pendingFailureLineIndex = index;
    const frame = mapped.get(index);
    if (frame === undefined || pendingFailureLineIndex === undefined) continue;
    if (frame.prefix !== "" && !prefixByLineIndex.has(pendingFailureLineIndex)) {
      prefixByLineIndex.set(pendingFailureLineIndex, frame.prefix);
    }
    if (process.env.GITHUB_ACTIONS === "true") {
      const annotation = annotationForFrame(frame, lines, pendingFailureLineIndex, index);
      if (annotation !== null && !annotations.has(annotation.key))
        annotations.set(annotation.key, annotation);
    }
    pendingFailureLineIndex = undefined;
  }

  const rewritten: string[] = [];
  let pendingRerunCommand: string | null = null;
  for (const [index, line] of lines.entries()) {
    const frame = mapped.get(index);
    if (frame !== undefined) {
      if (frame.sourceFrame !== null) rewritten.push(frame.sourceFrame);
      else rewritten.push(frame.originalLine);
      rewritten.push(frame.generatedFrame);
      if (frame.warningFrame !== null) rewritten.push(frame.warningFrame);
      pendingRerunCommand = frame.rerunCommand;
      continue;
    }
    const prefix = prefixByLineIndex.get(index);
    if (prefix !== undefined) {
      rewritten.push(`${prefix} ${line}`);
      if (pendingRerunCommand !== null && line.startsWith("(fail) ")) {
        rewritten.push(`Re-run: ${pendingRerunCommand}`);
        pendingRerunCommand = null;
      }
      continue;
    }
    rewritten.push(line);
    if (pendingRerunCommand !== null && line.startsWith("(fail) ")) {
      rewritten.push(`Re-run: ${pendingRerunCommand}`);
      pendingRerunCommand = null;
    }
  }
  if (pendingRerunCommand !== null) rewritten.push(`Re-run: ${pendingRerunCommand}`);
  const rewrittenOutput = rewritten.join("\n");
  if (annotations.size === 0) return rewrittenOutput;
  const annotationOutput = [...annotations.values()].map(annotationLine).join("\n");
  return rewrittenOutput.endsWith("\n")
    ? `${rewrittenOutput}${annotationOutput}`
    : `${rewrittenOutput}\n${annotationOutput}`;
};

if (import.meta.main) {
  const input = await new Response(Bun.stdin.stream()).text();
  process.stdout.write(rewriteScenarioSourceMappedOutput(input));
}
