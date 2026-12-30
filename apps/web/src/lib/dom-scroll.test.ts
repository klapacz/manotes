// @vitest-environment jsdom
import { expect, it } from "vite-plus/test";
import { DOMScroll } from "./dom-scroll";

it("keeps revealing the third pane when focus returns to the middle pane", async () => {
  const { grid, middle, last } = workspace();
  const done = DOMScroll.reveal(last);

  expect(DOMScroll.reveal(middle)).toBe(done);
  await done;
  expect(grid.scrollLeft).toBe(520);
  expect(grid.style.scrollSnapType).toBe("");
});

it("reverses an unfinished reveal when closing the third pane", async () => {
  const { grid, middle, last } = workspace();
  const opening = DOMScroll.reveal(last);
  grid.scrollLeft = 200;
  const closing = DOMScroll.reveal(middle, { align: "end" });

  await Promise.all([opening, closing]);
  expect(grid.scrollLeft).toBe(0);
  expect(grid.style.scrollSnapType).toBe("");
});

it("ignores vertical wheel input but yields to a horizontal gesture", async () => {
  const { grid, last } = workspace();
  const done = DOMScroll.reveal(last);

  grid.dispatchEvent(new WheelEvent("wheel", { deltaY: 1 }));
  expect(grid.style.scrollSnapType).toBe("none");
  grid.dispatchEvent(new WheelEvent("wheel", { deltaX: -20 }));

  await done;
  expect(grid.scrollLeft).toBe(0);
  expect(grid.style.scrollSnapType).toBe("");
});

it("finishes on the third pane if the workspace narrows to one column", async () => {
  const { grid, last, resize } = workspace();
  const done = DOMScroll.reveal(last);

  resize(780);
  await done;
  expect(grid.scrollLeft).toBe(1560);
});

function workspace() {
  let width = 1040;
  const grid = document.createElement("main");
  grid.style.overflowX = "auto";
  grid.getBoundingClientRect = () => new DOMRect(0, 0, width, 800);

  function pane(index: number) {
    const element = document.createElement("section");
    element.getBoundingClientRect = () => {
      const size = width >= 960 ? width / 2 : width;

      return new DOMRect(index * size - grid.scrollLeft, 0, size, 800);
    };

    grid.append(element);

    return element;
  }

  pane(0);

  return { grid, middle: pane(1), last: pane(2), resize: (next: number) => (width = next) };
}
