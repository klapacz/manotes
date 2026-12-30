import type { JSX } from "@solidjs/web";
import { keyArray } from "@solid-primitives/keyed";
import { createListTransition, type OnListChange } from "@solid-primitives/transition-group";
import {
  For,
  Show,
  createContext,
  createEffect,
  createSignal,
  onSettled,
  useContext,
  type Accessor,
} from "solid-js";
import { PaneCursor } from "./pane.cursor";
import type { PaneSchema } from "@manotes/shared/record/pane.schema";
import { Array, pipe, Option, Number } from "effect";
import { DOMScroll } from "../dom-scroll";
import { animate } from "motion";
import { Focus } from "../../components/record/focus";
import { ChevronLeftIcon, ChevronRightIcon } from "../../components/icons";
import { Button } from "../../components/ui/button";
import { PaneGrid } from "../../components/record/pane";

type Props = {
  panes: Accessor<PaneCursor.Stack>;
  children: (
    pane: Accessor<PaneSchema.Pane>,
    index: Accessor<number>,
    ref: (element: HTMLElement) => void,
  ) => JSX.Element;
};

type Ctx = {
  firstVisible: Accessor<number>;
  scrollToPane: (input: PaneSchema.PaneInput) => { done: Promise<void>; found: boolean };
};

const edgeButton =
  "absolute top-1/2 z-1 h-11 w-6 -translate-y-1/2 cursor-pointer border border-hairline bg-bg-subtle text-fg-subtle hover:bg-control hover:text-fg";

const Context = createContext<Ctx>();

type Item = {
  value: Accessor<PaneSchema.Pane>;
  index: Accessor<number>;
  ref: HTMLElement | undefined;
};

export function Root(props: Props): JSX.Element {
  const focus = Focus.use();
  let cancelResize: (() => void) | undefined;
  let finishExit: (() => void) | undefined;

  const current = keyArray(
    props.panes,
    (pane) => pane.paneId,
    (value, index): Item => ({ value, index, ref: undefined }),
  );

  const rendered = createListTransition(current, {
    exitMethod: "keep-index",
    onChange: (opts) => {
      const transition = prepareScrollTransition(opts);

      if (Option.isNone(transition)) return;

      // Both opening and closing a pair can leave the grid clipped.
      cancelResize?.();
      // History can reopen the same pane before its old copy has finished exiting.
      finishExit?.();

      const { prev, next, prefix, postfix, exitAndScrollTo, removeImmediatelyAndScrollTo } =
        transition.value;

      if (next.length === 1 && prev.includes(next[0])) {
        return void exitAndScrollTo(next[0], "start");
      }

      if (prev.length > next.length) {
        // Pure back navigation: A B C -> A B. Removed panes must stay until scroll ends.
        if (prefix.length === next.length) {
          return void exitAndScrollTo(Array.lastNonEmpty(next), "end");
        }

        // Pure back navigation from the front: A B C -> B C. Removed panes must stay until scroll ends.
        if (postfix.length === next.length) {
          return void exitAndScrollTo(Array.headNonEmpty(next), "start");
        }
      }

      // Branch/forward navigation: A B C -> A B D. Remove old branch, then scroll to D.
      void removeImmediatelyAndScrollTo(Array.lastNonEmpty(next));
    },
  });

  const scrollToPane = (input: PaneSchema.PaneInput) => {
    const filter = PaneCursor.inputMatches(input);

    // Check the canonical stack first; rendered panes can include exiting transition items.
    const inStack = props.panes().some(filter);

    if (!inStack) return { found: false, done: Promise.resolve() };

    const inUI = rendered().find((item) => filter(item.value()));

    if (!inUI) return { found: true, done: Promise.resolve() };

    return { found: true, done: scrollTo(inUI) };
  };

  function prepareScrollTransition(opts: Parameters<OnListChange<Item>>[0]) {
    const finish = () => opts.finishRemoved(opts.removed);

    // The list also keeps panes still exiting from an earlier transition, e.g.
    // when closing twice quickly. They belong to neither stack.
    const prev = opts.list.filter(
      (item) => opts.unchanged.includes(item) || opts.removed.includes(item),
    );

    const next = opts.list.filter(
      (item) => opts.unchanged.includes(item) || opts.added.includes(item),
    );

    // Shared leading panes: A B C -> A B D has prefix A B.
    const prefix = Array.takeWhile(next, (item, i) => item === prev[i]);
    // Same stack; no navigation change to animate.
    const unchanged = prev.length === next.length && prefix.length === next.length;

    if (!Array.isArrayNonEmpty(next) || unchanged) {
      finish();

      return Option.none();
    }

    // Shared trailing panes: A B C -> B C has postfix B C.
    const prevReversed = Array.reverse(prev);

    const postfix = pipe(
      Array.reverse(next),
      Array.takeWhile((item, i) => item === prevReversed[i]),
    );

    async function exitAndScrollTo(target: Item, align: DOMScroll.Align = "nearest") {
      const end = () => {
        finishExit = undefined;
        finish();
      };

      finishExit = end;
      await resolveMicrotask();

      if (finishExit !== end) return;

      const pane = target.ref;
      const expand = next.length === 1 && pane !== undefined && canResize(pane);
      const slide = expand && prev.length === 2;

      const animations = opts.removed.map((item) => {
        if (!item.ref) return;

        item.ref.style.pointerEvents = "none";

        if (slide) return;

        return animate(item.ref, { opacity: 0 }, { duration: 0.15, ease: "easeOut" });
      });

      const resize = expand ? resizePane(pane, { from: 50, to: 100, slide }) : undefined;

      await Promise.all([scrollTo(target, { align }), resize, ...animations]);

      if (finishExit === end) end();
    }

    async function removeImmediatelyAndScrollTo(target: Item) {
      finish();
      await resolveMicrotask();

      const first = prefix[0]?.ref;

      if (prev.length === 1 && next.length === 2 && first && canResize(first)) {
        void resizePane(first, { from: 100, to: 50, slide: true });
      }

      await scrollTo(target);
    }

    return Option.some({
      next,
      prev,
      prefix,
      postfix,
      exitAndScrollTo,
      removeImmediatelyAndScrollTo,
    });
  }

  function canResize(pane: HTMLElement) {
    return getComputedStyle(pane).getPropertyValue("--pane-columns") === "2";
  }

  function resizePane(pane: HTMLElement, options: { from: number; to: number; slide: boolean }) {
    // Clip a sliding pair so focus cannot scroll it. Longer stacks still need to scroll.
    const grid = options.slide ? pane.parentElement : null;
    const left = options.slide ? pane.previousElementSibling : null;

    if (grid) grid.style.overflow = "clip";

    const resize = (width: number) => {
      pane.style.flexBasis = width + "%";

      if (left instanceof HTMLElement) left.style.marginLeft = 50 - width + "%";
    };

    resize(options.from);

    // Motion's stop() leaves its promise pending. A superseded close must
    // still release its exiting panes.
    const { promise, resolve } = Promise.withResolvers<void>();

    const clear = () => {
      pane.style.flexBasis = "";

      if (left instanceof HTMLElement) left.style.marginLeft = "";

      if (grid) grid.style.overflow = "";

      cancelResize = undefined;
      resolve();
    };

    const animation = animate(options.from, options.to, {
      duration: 0.22,
      ease: "easeOut",
      onUpdate: resize,
      onComplete: clear,
    });

    cancelResize = () => {
      animation.stop();
      clear();
    };

    return promise;
  }

  async function scrollTo(item: Item, options?: DOMScroll.Options) {
    // Focus may wait for the pane to load or be superseded; scrolling must not.
    focus.request(Focus.id(item.value().paneId).pane());

    if (item.ref) await DOMScroll.reveal(item.ref, options);
  }

  function mountPane(item: Item, el: HTMLElement) {
    item.ref = el;

    if (current().length === 1) {
      animate(el, { opacity: [0.45, 1] }, { duration: 0.15, ease: "easeOut" });
    }
  }

  onSettled(() => {
    const last = rendered()?.at(-1);

    if (last) void scrollTo(last, { behavior: "instant" });
  });

  function move(delta: number) {
    const focusedPane = focus.targetId();
    const actual = current();

    const index = pipe(
      Array.findFirstIndex(actual, (value) => value.value().paneId === focusedPane?.paneId),
      Option.getOrElse(() => 0),
      (idx) => idx + delta,
      Number.clamp({
        minimum: 0,
        maximum: actual.length - 1,
      }),
    );

    const pane = actual[index];

    if (!pane) return false;

    void scrollTo(pane);

    return true;
  }

  const fnode = Focus.createNode(() => ({}));

  const { firstVisible, visibleCount } = usePaneViewport(fnode.element, (first) => {
    cancelResize?.();

    // Keep focus in view when the pair collapses, unless the user already scrolled away.
    const id = focus.targetId()?.paneId;

    const pane = current()
      .slice(first, first + 2)
      .find((item) => item.value().paneId === id);

    if (pane?.ref) void DOMScroll.reveal(pane.ref, { behavior: "instant" });
  });

  const previous = () => current()[firstVisible() - 1];
  const next = () => current()[firstVisible() + visibleCount()];

  fnode.registerShortcuts([
    {
      key: [["L"], ["ArrowRight"]],
      allowRepeat: true,
      handler: () => move(1),
    },
    {
      key: [["H"], ["ArrowLeft"]],
      allowRepeat: true,
      handler: () => move(-1),
    },
  ]);

  return (
    <Focus.NodeProvider node={fnode}>
      <Context value={{ scrollToPane, firstVisible }}>
        <Focus.Element as={PaneGrid}>
          <For each={rendered()}>
            {(item) => props.children(item.value, item.index, (el) => mountPane(item, el))}
          </For>
        </Focus.Element>
        <Show when={previous()}>
          {(pane) => (
            <Button
              class={`${edgeButton} left-0 rounded-l-none rounded-r-xl border-l-0`}
              variant="plain"
              size="icon-sm"
              aria-label="Show previous pane"
              title="Show previous pane"
              onClick={() => void scrollTo(pane())}
            >
              <ChevronLeftIcon />
            </Button>
          )}
        </Show>
        <Show when={next()}>
          {(pane) => (
            <Button
              class={`${edgeButton} right-0 rounded-r-none rounded-l-xl border-r-0`}
              variant="plain"
              size="icon-sm"
              aria-label="Show next pane"
              title="Show next pane"
              onClick={() => void scrollTo(pane())}
            >
              <ChevronRightIcon />
            </Button>
          )}
        </Show>
      </Context>
    </Focus.NodeProvider>
  );
}

export function use(): Ctx {
  const ctx = useContext(Context);

  if (!ctx) throw new Error("PaneScroll.use must be used inside PaneScroll.Root");

  return ctx;
}

// Track the scroll position separately from focus. A trackpad can move the
// workspace while the focused editor stays in the same pane.
function usePaneViewport(
  element: Accessor<HTMLElement | undefined>,
  onSingleColumn: (first: number) => void,
) {
  const [firstVisible, setFirstVisible] = createSignal(0);
  const [visibleCount, setVisibleCount] = createSignal(2);

  createEffect(element, (grid) => {
    if (!grid) return;

    let viewportWidth = 0;
    let paneWidth = 0;

    const onScroll = () => {
      // A resize can emit a scroll before the observer sees the new column width.
      if (paneWidth > 0 && viewportWidth === grid.clientWidth) {
        setFirstVisible(Math.round(grid.scrollLeft / paneWidth));
      }
    };

    const observer = new ResizeObserver(() => {
      const columns = parseInt(getComputedStyle(grid).getPropertyValue("--pane-columns"), 10);

      if (paneWidth > 0 && columns < visibleCount()) onSingleColumn(firstVisible());
      viewportWidth = grid.clientWidth;
      paneWidth = viewportWidth / columns;
      setVisibleCount(columns);
      onScroll();
    });

    observer.observe(grid);
    grid.addEventListener("scroll", onScroll);

    return () => {
      observer.disconnect();
      grid.removeEventListener("scroll", onScroll);
    };
  });

  return { firstVisible, visibleCount };
}

function resolveMicrotask() {
  return new Promise<void>((resolve) => queueMicrotask(resolve));
}

export * as PaneScroll from "./pane.scroll";
