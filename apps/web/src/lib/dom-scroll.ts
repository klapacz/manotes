import { animate } from "motion";

export type Align = "start" | "end" | "nearest";

export type Options = {
  readonly behavior?: "smooth" | "instant";
  readonly align?: Align;
};

type Scroll = {
  readonly target: number;
  readonly done: Promise<void>;
  readonly stop: () => void;
};

const active = new WeakMap<HTMLElement, Scroll>();

/**
 * Reveal `el` horizontally in its scroll parent; resolves once the scroll ends.
 *
 * We animate instead of native smooth scrolling: Safari can leave an interrupted
 * native scroll between `snap-mandatory` points. Snap is off while we animate and
 * the animation ends on a snap point. A horizontal gesture hands control back
 * to native scrolling and its snap. A new call retargets.
 */
export function reveal(el: HTMLElement, options: Options = {}): Promise<void> {
  const scroller = getScrollParent(el);

  if (!scroller) return Promise.resolve();

  const current = active.get(scroller);
  const align = options.align ?? "nearest";
  const from = scroller.scrollLeft;
  const target = targetScrollLeft(el, scroller, align, current?.target ?? from);

  // Focus can enter either pane of the destination pair during the scroll.
  if (current && options.behavior !== "instant" && Math.abs(current.target - target) <= 1) {
    return current.done;
  }

  current?.stop();

  if (options.behavior === "instant" || Math.abs(target - from) <= 1) {
    scroller.scrollLeft = target;

    return Promise.resolve();
  }

  const { promise: done, resolve: settle } = Promise.withResolvers<void>();

  const onWheel = (event: WheelEvent) => {
    if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) stop();
  };

  const stop = () => {
    if (active.get(scroller) !== scroll) return;
    active.delete(scroller);
    animation.stop();
    scroller.removeEventListener("wheel", onWheel);
    scroller.removeEventListener("touchstart", stop);
    scroller.style.scrollSnapType = "";
    settle();
  };

  const scroll: Scroll = { target, done, stop };

  active.set(scroller, scroll);
  scroller.style.scrollSnapType = "none";
  scroller.addEventListener("wheel", onWheel, { passive: true });
  scroller.addEventListener("touchstart", stop, { passive: true });

  // `stop()` does not resolve motion's `finished`; settle through our own `stop`.
  const animation = animate(from, target, {
    duration: 0.2,
    ease: "easeOut",
    onUpdate: (x) => (scroller.scrollLeft = x),
    onComplete: () => {
      // The workspace can change columns or lose an exiting pane mid-scroll.
      if (scroller.contains(el)) {
        scroller.scrollLeft = targetScrollLeft(el, scroller, align, scroller.scrollLeft);
      }

      stop();
    },
  });

  return done;
}

function targetScrollLeft(
  el: HTMLElement,
  scroller: HTMLElement,
  align: Align,
  position: number,
): number {
  const pane = el.getBoundingClientRect();
  const viewport = scroller.getBoundingClientRect();
  const start = scroller.scrollLeft + pane.left - viewport.left;
  const end = scroller.scrollLeft + pane.right - viewport.right;

  // A fully visible pane can take focus without moving either column.
  if (align === "start") return start;

  if (align === "end") return end;

  return Math.min(start, Math.max(end, position));
}

function getScrollParent(el: HTMLElement): HTMLElement | null {
  let node = el.parentElement;

  while (node) {
    const { overflowX, overflowY } = getComputedStyle(node);

    if (/(auto|scroll|overlay)/.test(overflowX + overflowY)) return node;
    node = node.parentElement;
  }

  return null;
}

export * as DOMScroll from "./dom-scroll.ts";
