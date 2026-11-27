import type { ComponentProps, ValidComponent } from "@solidjs/web";
import { createEventListener } from "@solid-primitives/event-listener";
import { mergeRefs } from "@solid-primitives/refs";
import { Data } from "effect";
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onSettled,
  omit,
  useContext,
  type Accessor,
  type ParentProps,
  type Setter,
} from "solid-js";
import { Dynamic } from "@solidjs/web";
import { FocusDOM } from "../../lib/focus-dom";
import { Shortcuts } from "../../lib/shortcuts";
import type { RecordSchema } from "@manotes/shared/record.schema";
import { PaneCtx } from "../../lib/record/pane.ctx";
import type { PaneSchema } from "@manotes/shared/record/pane.schema";

export type FocusId = Data.TaggedEnum<{
  Pane: { readonly paneId: PaneSchema.Id };
  Record: { readonly paneId: PaneSchema.Id; readonly recordId: RecordSchema.Id };
  Editor: { readonly paneId: PaneSchema.Id; readonly recordId: RecordSchema.Id };
  Revision: { readonly paneId: PaneSchema.Id; readonly revisionId: string };
}>;

export const FocusId = Data.taggedEnum<FocusId>();

/** How a request scrolls its destination into view; omitted keeps the reading position. */
export interface RequestOptions {
  readonly reveal?: "always" | "if-hidden";
}

type DOM = ReturnType<typeof FocusDOM.create<FocusId, RequestOptions>>;

export interface ContextValue {
  activeId(): FocusId | null;
  pendingId(): FocusId | null;
  /** Where navigation resolves from: the pending request, else actual focus. */
  targetId(): FocusId | null;
  request(id: FocusId, options?: RequestOptions): void;
  /** Request the nearest target containing focus; false when there is none. */
  requestParent(): boolean;
}

interface ContextState extends ContextValue {
  readonly dom: DOM;
  readonly scopes: WeakMap<Element, Scope>;
  readonly highlightedElement: Accessor<Element | null>;
}

interface TargetOptions {
  readonly id: FocusId;
  readonly enabled?: boolean;
  readonly focus: (element: HTMLElement, options: RequestOptions | undefined) => void;
}

type Options = TargetOptions | { readonly id?: undefined };

export interface Node {
  readonly id: Accessor<FocusId | undefined>;
  readonly element: Accessor<HTMLElement | undefined>;
  readonly setElement: Setter<HTMLElement | undefined>;
  highlighted(): boolean;
  highlightWithin(): boolean;
  registerShortcuts(bindings: readonly Shortcuts.Binding[]): void;
}

interface Scope extends Node {
  handleKeyDown(event: KeyboardEvent): boolean;
}

const Context = createContext<ContextState>();

const NodeContext = createContext<Node>();

export function Provider(props: ParentProps) {
  const dom = FocusDOM.create<FocusId, RequestOptions>();
  const scopes = new WeakMap<Element, Scope>();

  // Keep the canvas target highlighted while a button or portal owns native
  // focus. This is presentation memory only; commands always use actual focus.
  const highlightedElement = createMemo<Element | null>(
    (previous) => {
      const element = dom.activeElement();

      return element && scopes.get(element)?.id() ? element : previous;
    },
    { loadingValue: null },
  );

  const isTarget = (target: EventTarget | null) => {
    return target instanceof HTMLElement && !!scopes.get(target)?.id();
  };

  const ancestry = (element: Element | null) => {
    const nodes: Scope[] = [];

    for (let current = element; current; current = current.parentElement) {
      const node = scopes.get(current);

      if (node) nodes.push(node);
    }

    return nodes;
  };

  const parentId = () => {
    return ancestry(dom.activeElement()?.parentElement ?? null)
      .find((node) => node.id())
      ?.id();
  };

  const value: ContextState = {
    dom,
    scopes,
    highlightedElement,
    activeId: dom.activeId,
    pendingId: dom.pendingId,
    targetId: () => dom.pendingId() ?? dom.activeId(),
    request: dom.request,
    requestParent: () => {
      const id = parentId();

      if (id) dom.request(id);

      return id !== undefined;
    },
  };

  // Focus that falls to the body left a canvas target because its element moved
  // or was removed. A moved element gets focus back; otherwise its pane is entered.
  createEventListener(document, "focusout", (event) => {
    const target = event.target;

    if (event.relatedTarget !== null || !(target instanceof HTMLElement)) return;

    // Recover registered canvas elements, not overlay inputs inside their DOM.
    // The registry snapshot can still describe the previous native focus target.
    const lost = scopes.get(target)?.id();

    if (!lost) return;

    queueMicrotask(() => {
      if (document.activeElement !== document.body) return;

      if (target.isConnected) target.focus({ preventScroll: true });
      else dom.request(FocusId.Pane({ paneId: lost.paneId }));
    });
  });

  // Browse commands replace the pending request themselves, after reading it.
  // Unhandled keys and manual pointer/scroll input cancel a deferred request.
  createEventListener(document, "pointerdown", dom.cancel, { capture: true });
  createEventListener(document, "wheel", dom.cancel, { capture: true, passive: true });
  createEventListener(document, "touchstart", dom.cancel, { capture: true, passive: true });
  createEventListener(document.body, "keydown", (event) => {
    if (event.defaultPrevented || event.isComposing) return;

    if (!Shortcuts.controlOwnsKey(event.target, event)) {
      for (const node of ancestry(dom.activeElement())) {
        if (node.handleKeyDown(event)) return;
      }

      // Escape leaves a local control, such as a button, for its focus target.
      if (event.key === "Escape" && !isTarget(event.target) && value.requestParent()) {
        event.preventDefault();

        return;
      }
    }

    dom.cancel();
  });

  return <Context value={value}>{props.children}</Context>;
}

export function use(): ContextValue {
  return useContextState();
}

/** Component scopes own commands; registering a scope never focuses it. */
export function createNode(options: () => Options): Node {
  const context = useContextState();
  const resolved = createMemo(options);
  const [element, setElement] = createSignal<HTMLElement>();
  const [mounted, setMounted] = createSignal(false);
  const shortcuts = Shortcuts.create();

  const node: Scope = {
    id: () => resolved().id,
    element,
    setElement,
    highlighted: () => !!element() && context.highlightedElement() === element(),
    highlightWithin: () => element()?.contains(context.highlightedElement()) ?? false,
    registerShortcuts: shortcuts.register,
    handleKeyDown: shortcuts.handle,
  };

  onSettled(() => {
    setMounted(true);
  });
  createEffect(
    () => ({ current: element(), options: resolved(), mounted: mounted() }),
    ({ current, options, mounted }) => {
      if (!mounted || !current) return;
      context.scopes.set(current, node);

      const unregister =
        options.id && options.enabled !== false
          ? context.dom.register({
              id: options.id,
              element: current,
              focus: (request) => options.focus(current, request),
            })
          : undefined;

      return () => {
        // Solid runs effect cleanups before removing the element from the DOM.
        // Removing `current` from `scopes` here means the `focusout` listener
        // can no longer identify it, so recover to the pane if focus falls to body.
        const hadFocus = document.activeElement === current;
        context.scopes.delete(current);
        unregister?.();

        if (hadFocus && options.id) {
          const paneId = options.id.paneId;

          queueMicrotask(() => {
            if (document.activeElement !== document.body) return;

            if (current.isConnected) current.focus({ preventScroll: true });
            else context.dom.request(FocusId.Pane({ paneId }));
          });
        }
      };
    },
  );

  return node;
}

/** A record target: Enter edits the record, and its editor's Escape returns here. */
export function createRecordNode(
  recordId: Accessor<RecordSchema.Id>,
  options: () => Omit<TargetOptions, "id">,
): Node {
  const context = useContextState();
  const ids = useId();
  const node = createNode(() => ({ ...options(), id: ids.record(recordId()) }));

  node.registerShortcuts([
    {
      key: [["Enter"]],
      handler: () => {
        context.request(ids.editor(recordId()), { reveal: "always" });

        return true;
      },
    },
  ]);

  return node;
}

export function NodeProvider(props: ParentProps<{ node: Node }>) {
  return <NodeContext value={props.node}>{props.children}</NodeContext>;
}

export function useNode(): Node {
  const node = useContext(NodeContext);

  if (!node) throw new Error("Expected focus scope");

  return node;
}

export function Element<T extends ValidComponent = "div">(props: ComponentProps<T> & { as?: T }) {
  const node = useNode();
  const local = props;
  const rest = omit(props, "as", "ref", "tabIndex");

  return (
    <Dynamic
      component={local.as ?? "div"}
      ref={mergeRefs(node.setElement, local.ref)}
      tabIndex={local.tabIndex ?? -1}
      {...rest}
    />
  );
}

export const id = (paneId: PaneSchema.Id) => ({
  pane: () => FocusId.Pane({ paneId }),
  record: (recordId: RecordSchema.Id) => FocusId.Record({ paneId, recordId }),
  editor: (recordId: RecordSchema.Id) => FocusId.Editor({ paneId, recordId }),
  revision: (revisionId: string) => FocusId.Revision({ paneId, revisionId }),
});

export function recordIn(
  paneId: PaneSchema.Id,
  target: FocusId | null,
): RecordSchema.Id | undefined {
  if (!target || target.paneId !== paneId) return undefined;

  if (FocusId.$is("Record")(target) || FocusId.$is("Editor")(target)) return target.recordId;

  return undefined;
}

export function revisionIn(paneId: PaneSchema.Id, target: FocusId | null): string | undefined {
  if (!target || target.paneId !== paneId) return undefined;

  return FocusId.$is("Revision")(target) ? target.revisionId : undefined;
}

export function createListNavigation<Id>(opts: {
  readonly items: Accessor<readonly Id[]>;
  readonly currentId: (target: FocusId | null) => Id | undefined;
  readonly toFocusId: (id: Id) => FocusId;
  readonly remembered?: Accessor<Id | undefined>;
}) {
  const focus = use();

  const jump = (index: number) => {
    const id = opts.items().at(index);

    if (id === undefined) return false;

    focus.request(opts.toFocusId(id), { reveal: "if-hidden" });

    return true;
  };

  const move = (delta: number) => {
    const ids = opts.items();

    if (ids.length === 0) return false;

    const current = opts.currentId(focus.targetId());
    const at = current !== undefined ? ids.indexOf(current) : -1;
    const nextIndex = Math.max(0, Math.min(ids.length - 1, at < 0 ? 0 : at + delta));

    focus.request(opts.toFocusId(ids[nextIndex]!), { reveal: "always" });

    return true;
  };

  const focusInitial = () => {
    const ids = opts.items();
    const previous = opts.remembered?.();
    const target = previous !== undefined && ids.includes(previous) ? previous : ids[0];

    if (target !== undefined) focus.request(opts.toFocusId(target), { reveal: "if-hidden" });
  };

  const shortcuts: readonly Shortcuts.Binding[] = [
    { key: [["G"]], handler: () => jump(0) },
    { key: [["Shift+G"]], handler: () => jump(-1) },
    { key: [["J"], ["ArrowDown"]], allowRepeat: true, handler: () => move(1) },
    { key: [["K"], ["ArrowUp"]], allowRepeat: true, handler: () => move(-1) },
  ];

  return { jump, move, focusInitial, shortcuts };
}

export function useId() {
  const pane = PaneCtx.use();
  const ids = () => id(pane.pane().paneId);

  return {
    pane: () => ids().pane(),
    record: (recordId: RecordSchema.Id) => ids().record(recordId),
    editor: (recordId: RecordSchema.Id) => ids().editor(recordId),
    revision: (revisionId: string) => ids().revision(revisionId),
  };
}

export function focusBrowseTarget(target: HTMLElement) {
  target.focus({ preventScroll: true });

  const document = target.ownerDocument;

  if (document.activeElement !== target || target.isContentEditable) return;

  const selection = document.getSelection();
  const anchor = selection?.anchorNode;
  const element = anchor instanceof globalThis.Element ? anchor : anchor?.parentElement;
  const editor = element?.closest('[contenteditable="true"]');

  // Safari can resume typing at a retained DOM caret after pane/record navigation.
  // Clear only the native editor selection; ProseMirror restores its saved one
  // on re-entry. Ordinary blur (e.g. a toolbar click) does not go through here.
  if (selection && editor?.contains(selection.focusNode)) selection.removeAllRanges();
}

function useContextState(): ContextState {
  const context = useContext(Context);

  if (!context) throw new Error("Focus requires its Provider");

  return context;
}

export function revealInContainer(
  element: HTMLElement,
  container: HTMLElement | undefined,
  mode: NonNullable<RequestOptions["reveal"]>,
) {
  if (!container) return;

  const itemRect = element.getBoundingClientRect();
  const viewRect = container.getBoundingClientRect();

  if (mode === "if-hidden") {
    const intersects = itemRect.bottom > viewRect.top && itemRect.top < viewRect.bottom;

    if (intersects) return;
  }

  const tallerThanView = itemRect.height > viewRect.height;

  element.scrollIntoView({
    block: tallerThanView ? "start" : "nearest",
    inline: "nearest",
  });
}

export * as Focus from "./focus";
