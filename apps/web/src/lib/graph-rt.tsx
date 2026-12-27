import type { JSX } from "@solidjs/web";
import type { Types } from "effect";
import { createContext, useContext, type Accessor } from "solid-js";
import { BranchRt } from "./branch-rt";
import type { GraphRtManager } from "./graph-access/graph-rt-manager";
import { PrimaryColor } from "./primary-color";
import { RtBindings } from "./rt-bindings";

type Graph = Types.ExtractTag<GraphRtManager.State, "Ready">;

export type Context = Graph & { primaryColor: PrimaryColor.State };

const GraphContext = createContext<Accessor<Context>>();

export function Provider(props: { graph: Accessor<Graph>; children: JSX.Element }) {
  const primaryColor = PrimaryColor.use(() => props.graph().record.localGraphId);
  const graph = () => ({ ...props.graph(), primaryColor: primaryColor() });

  return (
    <GraphContext value={graph}>
      <BranchRt.Provider value={() => props.graph().rt}>{props.children}</BranchRt.Provider>
    </GraphContext>
  );
}

export function use() {
  return useContext(GraphContext);
}

export const { bind, useStream } = RtBindings.make(() => {
  const graph = use();

  return () => graph().rt;
});

export * as GraphRt from "./graph-rt";
