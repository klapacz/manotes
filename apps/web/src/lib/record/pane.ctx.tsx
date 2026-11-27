import type { JSX } from "@solidjs/web";
import { linkOptions } from "@tanstack/solid-router";
import { createContext, createMemo, useContext, type Accessor, type ParentProps } from "solid-js";
import { PaneCursor } from "./pane.cursor";
import { PaneSchema } from "@manotes/shared/record/pane.schema";

export type Ctx = {
  stack: Accessor<PaneCursor.Stack>;
  index: Accessor<number>;
  pane: Accessor<PaneSchema.Pane>;
};

const Context = createContext<Ctx | null>(null);

export function Provider(props: ParentProps<Ctx>): JSX.Element {
  return (
    <Context
      value={{
        stack: props.stack,
        index: props.index,
        pane: props.pane,
      }}
    >
      {props.children}
    </Context>
  );
}

export function use(): Ctx {
  const ctx = useContext(Context);

  if (!ctx) throw new Error("Must use inside PaneCtx.Provider");

  return ctx;
}

export function usePane(): Accessor<PaneSchema.Pane> {
  return use().pane;
}

export function useRecord(): Accessor<PaneSchema.PaneRecord> {
  const pane = usePane();

  return createMemo(() => {
    const current = pane();

    if (!PaneSchema.Pane.guards.record(current)) throw new Error("Current pane is not a record");

    return current;
  });
}

export function useRevisions(): Accessor<PaneSchema.PaneRevisions> {
  const pane = usePane();

  return createMemo(() => {
    const current = pane();

    if (!PaneSchema.Pane.guards.revisions(current)) {
      throw new Error("Current pane is not a revisions pane");
    }

    return current;
  });
}

export function useStream(): Accessor<PaneSchema.PaneStream> {
  const pane = usePane();

  return createMemo(() => {
    const current = pane();

    if (!PaneSchema.Pane.guards.stream(current)) throw new Error("Current pane is not a stream");

    return current;
  });
}

export function toCursor(ctx: Pick<Ctx, "stack" | "index">): PaneCursor.Cursor {
  return {
    stack: ctx.stack(),
    index: ctx.index(),
  };
}

export function paneLinkOptions(ctx: Ctx, transform: PaneCursor.Transform) {
  return linkOptions({
    from: "/$graph/",
    to: "/$graph",
    search: { panes: transform(toCursor(ctx)) },
    viewTransition: false,
    // PaneScroll and the virtual lists own scrolling. Router restoration would
    // reapply the previous scrollLeft after render, cancelling pane scrolls.
    resetScroll: false,
  });
}

export { paneLinkOptions as linkOptions };

export * as PaneCtx from "./pane.ctx";
