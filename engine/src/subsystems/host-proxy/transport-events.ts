import { randomBytes } from "node:crypto";

export const makeHostProxyCallId = (): string => `hp-${randomBytes(12).toString("hex")}`;
