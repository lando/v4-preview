declare module "js-yaml" {
  export class Type {
    constructor(
      tag: string,
      options: {
        readonly kind: "scalar" | "sequence" | "mapping";
        readonly multi: true;
        readonly construct: (value: unknown, tag: string) => unknown;
      },
    );
  }

  interface Schema {
    extend(options: { readonly implicit: readonly Type[]; readonly explicit: readonly Type[] }): Schema;
  }

  export const CORE_SCHEMA: Schema;
  export const types: { readonly merge: Type };
  export class YAMLException extends Error {}
  export function load(content: string, options: { readonly schema: Schema }): unknown;
}
