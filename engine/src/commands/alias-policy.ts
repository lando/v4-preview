/** An app's `commandAliases`, as the ownership resolver reads it. */
export interface CommandAliasPolicy {
  readonly enabled?: boolean | undefined;
  readonly disabled?: ReadonlyArray<string> | undefined;
  readonly custom?: Readonly<Record<string, string>> | undefined;
}
