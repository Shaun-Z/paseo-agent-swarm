// What the picture that is being taken shows. The page sets it once, before it renders.
export type Answer = object | ((input: never) => unknown);
export const bench = {
  language: "en",
  rpc: {} as Record<string, Answer>,
  paseo: {} as unknown,
  settings: {} as Record<string, unknown>,
  tabState: undefined as unknown,
  /** Faults of the bench itself. A picture with such a fault is reported as failed. */
  problems: [] as string[],
};
