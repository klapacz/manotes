import { Runtime } from "psychoscript/effect";

export function make(globals: Runtime.Globals): Runtime.Runtime {
  return Runtime.make({
    limits: { timeoutMs: 15_000 },
    globals: () => ({ Buffer: undefined, require: undefined, ...globals }),
  });
}

export * as ScriptRuntime from "./script-runtime";
