import { createContext, useContext, type Accessor } from "solid-js";
import type { BranchRuntime } from "./branch-runtime";
import type { ManagedRuntime } from "./graph-runtime/managed-runtime";
import type { RuntimeError } from "./graph-runtime/manager";

type Runtime = Pick<ManagedRuntime<BranchRuntime.Services, RuntimeError>, "atom" | "runFork">;

export const Provider = createContext<Accessor<Runtime>>();

export function use() {
  return useContext(Provider);
}

export * as BranchRuntimeContext from "./branch-runtime-context";
