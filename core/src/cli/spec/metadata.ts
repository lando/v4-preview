export type AttachedFlagValue = {
  readonly remediation: string;
};

export type FlagConfig<T> = {
  /** Defer an explicitly empty value to the command's input validator. */
  readonly allowEmpty?: boolean;
  readonly aliases?: readonly string[];
  readonly char?: string;
  readonly default?: T;
  readonly description?: string;
  readonly helpValue?: string;
  /** Smallest accepted value for an integer flag; enforced before the command runs. */
  readonly min?: number;
  readonly multiple?: boolean;
  readonly options?: readonly string[];
  readonly parse?: (input: string) => T | Promise<T>;
  readonly required?: boolean;
  /** True when the flag carries secret material that must stay masked in events, JSON, and MCP. */
  readonly sensitive?: boolean;
  readonly valueType?: "string" | "integer";
};

type OptionFlagConfig<T> = FlagConfig<T> & {
  /** Require a nonempty value in the same token, separated by `=`. */
  readonly attachedValue?: AttachedFlagValue;
};

export type OptionFlag<T = string | number | undefined> = OptionFlagConfig<T> & {
  readonly multiple: boolean;
  readonly type: "option";
};

export type BooleanFlag<T = boolean | undefined> = FlagConfig<T> & {
  readonly type: "boolean";
};

export type FlagDefinition = OptionFlag | BooleanFlag;
export type FlagDefinitions = Readonly<Record<string, FlagDefinition>>;

/** Structural shape of a CLI flag definition consumed by parsers, help, and bundled descriptors. */
export interface CliFlagDefinition {
  readonly attachedValue?: AttachedFlagValue;
  readonly name?: string;
  readonly description?: string;
  readonly type?: string;
  readonly valueType?: "string" | "integer";
  readonly char?: string;
  readonly aliases?: ReadonlyArray<string>;
  readonly multiple?: boolean;
  readonly options?: ReadonlyArray<string>;
  readonly sensitive?: boolean;
}

/** Structural shape of a CLI positional arg definition consumed by parsers and help. */
export interface CliArgDefinition {
  readonly required?: boolean;
  readonly multiple?: boolean;
  readonly sensitive?: boolean;
}

export type ArgConfig = {
  readonly options?: readonly string[];
  readonly description?: string;
  readonly ignoreStdin?: boolean;
  readonly multiple?: boolean;
  readonly name?: string;
  readonly required?: boolean;
  readonly sensitive?: boolean;
};

export type ArgDefinition = ArgConfig & {
  readonly type: "option";
};

export type ArgDefinitions = Readonly<Record<string, ArgDefinition>>;

export const Flags = {
  string: <T extends string = string>(config: OptionFlagConfig<T> = {}): OptionFlag<T | undefined> => ({
    ...config,
    multiple: config.multiple ?? false,
    type: "option",
  }),
  integer: (config: OptionFlagConfig<number> = {}): OptionFlag<number | undefined> => ({
    ...config,
    multiple: config.multiple ?? false,
    type: "option",
    valueType: "integer",
  }),
  boolean: (config: FlagConfig<boolean> = {}): BooleanFlag<boolean | undefined> => ({
    ...config,
    type: "boolean",
  }),
} as const;

export const Args = {
  string: (config: ArgConfig = {}): ArgDefinition => ({ ...config, type: "option" }),
} as const;
