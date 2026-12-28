/** Stable input for values stored inside data volumes; runtime identity still uses the app name. */
export const dataNameFor = (input: {
  readonly dataName?: string | undefined;
  readonly appName: string;
}): string => input.dataName ?? input.appName;
