import { Schema } from "effect";
import { Timestamp } from "./_shared.ts";

// Operation milestones only: never carry user input, results, or error details.
const pre = <Name extends string>(name: Name) =>
  Schema.TaggedStruct(name, {
    eventName: Schema.tag(name),
    timestamp: Timestamp,
  });

const post = <Name extends string>(name: Name) =>
  Schema.TaggedStruct(name, {
    eventName: Schema.tag(name),
    timestamp: Timestamp,
    outcome: Schema.Literals(["success", "failure"]),
  });

export const PreCheckpointCreateEvent = pre("pre-checkpoint-create");
export type PreCheckpointCreateEvent = typeof PreCheckpointCreateEvent.Type;
export const PostCheckpointCreateEvent = post("post-checkpoint-create");
export type PostCheckpointCreateEvent = typeof PostCheckpointCreateEvent.Type;

export const PreCheckpointRestoreEvent = pre("pre-checkpoint-restore");
export type PreCheckpointRestoreEvent = typeof PreCheckpointRestoreEvent.Type;
export const PostCheckpointRestoreEvent = post("post-checkpoint-restore");
export type PostCheckpointRestoreEvent = typeof PostCheckpointRestoreEvent.Type;

export const recoveryEventMembers = [
  PreCheckpointCreateEvent,
  PostCheckpointCreateEvent,
  PreCheckpointRestoreEvent,
  PostCheckpointRestoreEvent,
] as const;
