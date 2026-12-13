import { Flags } from "./metadata";

export const yesFlag = (description?: string) =>
  Flags.boolean({ char: "y", ...(description === undefined ? {} : { description }), default: false });
