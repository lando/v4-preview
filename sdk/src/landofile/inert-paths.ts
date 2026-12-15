import { LandofileInertFields } from "../schema/landofile-inert-fields.ts";

const INERT_ROOT_FIELDS: ReadonlySet<string> = new Set(Object.keys(LandofileInertFields));

export const inertLandofilePath = (path: ReadonlyArray<string | number>): boolean =>
  typeof path[0] === "string" && INERT_ROOT_FIELDS.has(path[0]);
