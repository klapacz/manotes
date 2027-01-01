import * as Model from "@manotes/model";
import type { RecordRepo } from "@manotes/shared/record.repo";
import { Effect, MutableHashMap, Option, Predicate, Schema } from "effect";
import { Host } from "psychoscript/effect";
import {
  type Accessor,
  type Owner,
  createRoot,
  createMemo,
  createSignal,
  createReaction,
  getOwner,
  isDisposed,
  onCleanup,
  resolve,
  runWithOwner,
  flush,
} from "solid-js";
import { createFlow } from "./codeview-flow";
import { arena, Widget, type Renderer } from "./codeview-ui";

export type Rows = readonly RecordRepo.ViewRecord[];

export type UseRows = (filter: Model.Filter) => Accessor<Rows>;

const decodeId = Schema.decodeUnknownSync(Schema.Int);

export function make<N>(
  owner: Owner | null,
  useRows: UseRows,
  build: Renderer<N>,
  events: { click: (id: number) => void; rerender: () => void },
) {
  const root = runWithOwner(owner, () => {
    return createRoot((dispose) => ({ owner: getOwner()!, dispose }));
  });

  function scope<A>(init: (dispose: () => void) => A) {
    return runWithOwner(root.owner, () => createRoot(init));
  }

  type Region = {
    read: Accessor<readonly N[]>;
    write: (nodes: readonly N[]) => void;
    dispose?: () => void;
  };

  const regions = new Map<number, Region>();

  const queries = MutableHashMap.empty<
    Model.Filter,
    { read: Accessor<Rows>; dispose: () => void; uses: number }
  >();

  const memos = new Set<number>();
  const views = new Set<number>();
  const stack: ReturnType<typeof frame>[] = [];
  const commits = new Map<number, readonly N[]>();
  // Positive IDs belong to guest-declared parts. Solid allocates dynamic children.
  let nextSlot = -1;
  let running = false;

  function lookup(id: number): Region {
    const existing = regions.get(id);

    if (existing) return existing;

    const [read, write] = createSignal<readonly N[]>([]);
    const region = { read, write };
    regions.set(id, region);

    return region;
  }

  function lookupRead(id: number) {
    return lookup(id).read;
  }

  function query(filter: Model.Filter) {
    const existing = MutableHashMap.get(queries, filter);

    if (Option.isSome(existing)) return existing.value;

    const source = scope((dispose) => ({ read: useRows(filter), dispose, uses: 0 }));

    MutableHashMap.set(queries, filter, source);

    return source;
  }

  function invalidate(id: number, memo: boolean) {
    if (isDisposed(root.owner)) return;
    const idle = !memos.size && !views.size;
    (memo ? memos : views).add(id);

    if (idle && !running) events.rerender();
  }

  function frame(id: number, memo: boolean) {
    const region = lookup(id);
    region.dispose?.();

    return scope((dispose) => {
      region.dispose = dispose;
      const local = getOwner();
      const tracked = new Set<Accessor<unknown>>();

      function owned<A>(run: () => A) {
        return runWithOwner(local, run);
      }

      // The VM can pause between reads. Subscribe immediately, once per source.
      function track(read: Accessor<unknown>, source?: ReturnType<typeof query>) {
        if (tracked.has(read)) return;
        tracked.add(read);

        owned(() => {
          if (source) {
            source.uses++;
            onCleanup(() => {
              source.uses--;
            });
          }

          createReaction(() => invalidate(id, memo))(read);
        });
      }

      const nodes = arena<N>((props) => {
        if (Predicate.isTagged(props, "region")) invalidate(props.id, false);

        return build(props, events.click, lookupRead);
      });

      return { id, owned, track, nodes };
    });
  }

  const stream = hostFn(Schema.Tuple([Model.Filter]), ([filter]) => {
    return Effect.gen(function* () {
      const source = query(filter);
      const current = stack.at(-1);

      yield* Effect.tryPromise({ try: () => resolve(source.read), catch: (cause) => cause });
      current?.track(source.read, source);

      return source.read();
    });
  });

  function currentFrame() {
    const current = stack.at(-1);

    if (!current) throw new Error("Missing Codeview render.");

    return current;
  }

  const globals = {
    stream,
    flow: hostFn(Schema.Tuple([Schema.Boolean]), ([list]) => {
      const update = currentFrame().owned(() => {
        return createFlow(
          list,
          () => nextSlot--,
          (id) => {
            return build(Widget.cases.region.make({ id }), events.click, lookupRead);
          },
        );
      });

      return (input: Parameters<typeof update>[0]) => {
        return update(input, currentFrame().nodes.put);
      };
    }),
    signal: Host.fn(([initial]) => {
      const [read, set] = createSignal(initial);

      return Object.assign(
        () => {
          stack.at(-1)?.track(read);

          return read();
        },
        {
          mount: (key: number) => {
            const current = currentFrame();

            const value = current.owned(() => {
              return createMemo(() => {
                const item = read();

                if (item == null || item === false) return [];

                return [
                  build(Widget.cases.text.make({ text: String(item) }), events.click, lookupRead),
                ];
              });
            });

            return current.nodes.put(
              build(Widget.cases.region.make({ id: decodeId(key) }), events.click, () => value),
            );
          },
          set: (next: typeof initial) => {
            set(() => next);
            flush();
          },
        },
      );
    }),
    begin: hostFn(Schema.Tuple([Schema.Int, Schema.Boolean]), ([id, memo]) => {
      views.delete(id);
      stack.push(frame(id, memo));
    }),
    node: Host.fn(([input]) => {
      return currentFrame().nodes.node(input);
    }),
    commit: Host.fn(([ids]) => {
      const current = currentFrame();
      commits.set(current.id, current.nodes.finish(ids));
    }),
    end: Host.fn(() => {
      stack.pop();
    }),
    remove: hostFn(Schema.Tuple([Schema.Int]), ([id]) => {
      regions.get(id)?.dispose?.();
      regions.delete(id);
      commits.delete(id);
      views.delete(id);
      memos.delete(id);
    }),
    next: hostFn(Schema.Tuple([Schema.Boolean]), ([memosOnly]) => {
      const pending = memosOnly || memos.size ? memos : views;
      const id = pending.values().next().value;

      if (id !== undefined) pending.delete(id);

      return id;
    }),
  };

  function finish(success: boolean) {
    stack.length = 0;

    for (const [filter, entry] of queries) {
      if (entry.uses) continue;
      entry.dispose();
      MutableHashMap.remove(queries, filter);
    }

    if (success && !isDisposed(root.owner)) {
      for (const [id, nodes] of commits) lookup(id).write(nodes);
    }

    commits.clear();
    running = false;

    if (!success) {
      memos.clear();
      views.clear();
    } else if (memos.size || views.size) events.rerender();
  }

  return {
    globals,
    root: lookup(0).read,
    begin: () => {
      running = true;
    },
    finish,
    dispose: root.dispose,
  };
}

function hostFn<Args, A>(schema: Schema.Decoder<Args>, run: (args: Args) => A) {
  const decode = Schema.decodeUnknownSync(schema);

  return Host.fn((args) => run(decode(args)));
}

export * as CodeviewBridge from "./codeview-bridge";
