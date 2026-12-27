import { OpLogWriter } from "@manotes/shared/op-log-writer.service";
import { createContext, useContext, type Accessor } from "solid-js";
import type { BranchLayer } from "./graph-access/branch-layer";
import type { GraphLayer } from "./graph-access/graph-layer";
import { RtBindings } from "./rt-bindings";

type Rt = RtBindings.Rt<BranchLayer.Services, GraphLayer.Error>;

export const Provider = createContext<Accessor<Rt>>();

export function use() {
  return useContext(Provider);
}

export const { bind, useStream } = RtBindings.make(use);

export function useIsWritable() {
  const rt = use();

  return () => rt().runSync(OpLogWriter.isWritable);
}

export * as BranchRt from "./branch-rt";
