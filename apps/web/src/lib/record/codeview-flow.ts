import { Schema } from "effect";
import { For, Show, children, createSignal, flush, onCleanup } from "solid-js";

const decodeKeys = Schema.decodeUnknownSync(
  Schema.Array(Schema.Union([Schema.String, Schema.Finite])),
);

// Solid owns the lifetime and order of each row. Only its ID crosses into
// Psychoscript, where the corresponding builder and action closures live.
export function createFlow<N>(list: boolean, allocate: () => number, build: (id: number) => N) {
  const removed: number[] = [];

  class Slot {
    readonly id = allocate();
    readonly component = build(this.id);
    constructor(readonly fallback = false) {
      onCleanup(() => {
        removed.push(this.id);
      });
    }
  }

  const [keys, setKeys] = createSignal<readonly (string | number)[]>([]);
  const [when, setWhen] = createSignal(false);

  const control = list
    ? For({
        get each() {
          return keys();
        },
        children: () => new Slot(),
      })
    : Show({
        get when() {
          return when();
        },
        get children() {
          return new Slot();
        },
        get fallback() {
          return new Slot(true);
        },
      });

  const result = children(() => control);

  return (input: Parameters<typeof decodeKeys>[0], put: (component: N) => number) => {
    if (list) {
      const next = decodeKeys(input);

      if (new Set(next).size !== next.length) throw new Error("ui.for keys must be unique.");
      setKeys(next);
    } else {
      setWhen(input === true);
    }

    flush();

    const slots = result.toArray().map((slot) => {
      if (!(slot instanceof Slot)) throw new Error("Invalid Codeview child.");

      return { id: slot.id, fallback: slot.fallback, handle: put(slot.component) };
    });

    return { slots, removed: removed.splice(0) };
  };
}
