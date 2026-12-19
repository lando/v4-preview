/** Event builders for the quiet-tree suites, shaped like the blocks a `lando start` publishes. */
import {
  type LandoEvent,
  MessageWarnEvent,
  PostGlobalStartEvent,
  PreGlobalStartEvent,
  TaskCompleteEvent,
  TaskDetailEvent,
  TaskFailEvent,
  TaskStartEvent,
  TaskTreeCompleteEvent,
  TaskTreeStartEvent,
} from "@lando/sdk/events";
import { renderPlainLine } from "@lando/sdk/renderer";
import { Schema } from "effect";

export const timestamp = "2026-12-07T15:21:00.000Z";
const metadata = { resolvedAt: timestamp, source: "/lando/global/.lando.dist.yml", runtime: 4 };
const globalApp = { kind: "global", id: "global", root: "/lando/global" };
const globalPlan = {
  id: "global",
  name: "global",
  slug: "global",
  root: "/lando/global",
  provider: "lando",
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  events: {},
  metadata,
  extensions: {},
};

export const opened = (parentId: string, label: string, children: ReadonlyArray<string>): LandoEvent =>
  Schema.decodeUnknownSync(TaskTreeStartEvent)({
    _tag: "task.tree.start",
    parentId,
    label,
    children: children.map((id) => ({ id, label: id })),
    timestamp,
  });
export const started = (taskId: string, parentId: string): LandoEvent =>
  Schema.decodeUnknownSync(TaskStartEvent)({
    _tag: "task.start",
    taskId,
    parentId,
    label: taskId,
    timestamp,
  });
export const completed = (
  taskId: string,
  summary?: string,
  outcome?: "warn" | "info",
  disposition?: TaskCompleteEvent["disposition"],
): LandoEvent =>
  Schema.decodeUnknownSync(TaskCompleteEvent)({
    _tag: "task.complete",
    taskId,
    ...(summary === undefined ? {} : { summary }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(disposition === undefined ? {} : { disposition }),
    durationMs: 1,
    timestamp,
  });
export const failed = (taskId: string): LandoEvent =>
  Schema.decodeUnknownSync(TaskFailEvent)({ _tag: "task.fail", taskId, summary: "not ready", timestamp });
export const wrote = (taskId: string, line: string): LandoEvent =>
  Schema.decodeUnknownSync(TaskDetailEvent)({
    _tag: "task.detail",
    taskId,
    stream: "stdout",
    line,
    timestamp,
  });
export const closed = (
  parentId: string,
  durationMs: number,
  result: { readonly failed?: number; readonly outcome?: "failure" } = {},
): LandoEvent =>
  Schema.decodeUnknownSync(TaskTreeCompleteEvent)({
    _tag: "task.tree.complete",
    parentId,
    summary: `${parentId} done`,
    succeeded: 1,
    failed: 0,
    durationMs,
    ...result,
    timestamp,
  });
export const warned = (body: string): LandoEvent =>
  Schema.decodeUnknownSync(MessageWarnEvent)({ _tag: "message.warn", body, timestamp });
export const ensuringGlobals = (triggeredBy: "ensure-running" | "meta:global:start"): LandoEvent =>
  Schema.decodeUnknownSync(PreGlobalStartEvent)({
    _tag: "pre-global-start",
    scope: "global",
    app: globalApp,
    plan: globalPlan,
    triggeredBy,
    ensuringServices: ["traefik"],
    cached: false,
    timestamp,
  });
export const globalsEnsured = (): LandoEvent =>
  Schema.decodeUnknownSync(PostGlobalStartEvent)({
    _tag: "post-global-start",
    scope: "global",
    app: globalApp,
    plan: globalPlan,
    cached: false,
    timestamp,
  });

/** One tree with one step, the shape every block of a start has. */
export const block = (parentId: string, step: string, settle: ReadonlyArray<LandoEvent>, durationMs = 40) => [
  opened(parentId, parentId, [step]),
  started(step, parentId),
  ...settle,
  closed(parentId, durationMs),
];
export const readiness = (settle: ReadonlyArray<LandoEvent>, durationMs = 40) =>
  block("readiness-global", "wait-traefik", settle, durationMs);
export const ready = [completed("wait-traefik", "traefik (ready)")];

/** The undecorated line of every event: what narrating a tree in full means. */
export const plainLines = (events: ReadonlyArray<LandoEvent>): ReadonlyArray<string> =>
  events.flatMap((event) => {
    const line = renderPlainLine(event);
    return line === null ? [] : [line];
  });
