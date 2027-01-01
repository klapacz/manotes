import { RecordFormat } from "@manotes/shared/record/format";
import { ScriptRuntime } from "@manotes/shared/script-runtime";
import * as Api from "@manotes/api";
import { icons, type Renderer } from "./codeview-ui";
import { CodeviewBridge } from "./codeview-bridge";
import type { Owner } from "solid-js";
import type { ExecuteApi } from "@manotes/shared/execute-api";
import * as Model from "@manotes/model";

import dedent from "dedent";
import { type Cause, Data, Effect, Exit, Queue, Schema, Stream } from "effect";
import { Host, type Runtime } from "psychoscript/effect";
import guest from "./codeview-guest.js?raw";

export class ViewError extends Data.TaggedError("CodeviewRt.ViewError")<{ message: string }> {}

export type RecordApi = Pick<ExecuteApi.HostApi, "list" | "createRecord" | "editRecord">;

type Options<N> = {
  source: string;
  api: RecordApi;
  owner: Owner | null;
  useRows: CodeviewBridge.UseRows;
  build: Renderer<N>;
};

type Event = Data.TaggedEnum<{
  Start: {};
  Click: { id: number };
  Rerender: {};
}>;

const Event = Data.taggedEnum<Event>();

// Process one event at a time so an async click finishes before the next render.
export function stream<N>(options: Options<N>) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<Event, Cause.Done>();

      function send(event: Event) {
        Queue.offerUnsafe(events, event);
      }

      const view = make(options, send);
      yield* Effect.addFinalizer(() => Effect.sync(view.dispose));

      send(Event.Start());

      return Stream.fromQueue(events).pipe(
        Stream.mapEffect((event) => {
          return Event.$match(event, {
            Start: () => view.start.pipe(Effect.onError(() => Queue.end(events))),
            Click: ({ id }) => view.click(id),
            Rerender: () => view.rerender,
          }).pipe(
            Effect.match({
              onSuccess: () => ({ content: view.root, error: undefined }),
              onFailure: (error) => ({ content: undefined, error: error.message }),
            }),
          );
        }),
      );
    }),
  );
}

// Keep multiline literals and escape sequences in the interpolated scripts intact.
const script = dedent.withOptions({ alignValues: true, escapeSpecialCharacters: false });

const decodeDate = Schema.decodeUnknownEffect(Model.PlainDateString);

export function make<N>(options: Options<N>, send: (event: Event) => void) {
  const ui = CodeviewBridge.make(options.owner, options.useRows, options.build, {
    click: (id) => send(Event.Click({ id })),
    rerender: () => send(Event.Rerender()),
  });

  const api = options.api;

  const session = ScriptRuntime.make({
    formatDate: Host.fn(([date]) => {
      return decodeDate(date).pipe(Effect.map(RecordFormat.formatGroupLabel));
    }),
    bridge: ui.globals,
    api: {
      list: tool(Api.ListArgs, ([input]) => api.list(input ?? undefined), { type: "async" }),
      createRecord: tool(Api.CreateRecordArgs, ([init, ops = []]) => {
        return api.createRecord(init, ops);
      }),
      editRecord: tool(Api.EditRecordArgs, ([id, ops]) => api.editRecord(id, ops)),
    },
  }).experimental.session();

  const program = script`
    async function setup(ui, api) {
    ${options.source}
    }
    ${guest}
    const view = createView(setup, icons);
    await view.start();
  `;

  const render = Effect.fn("CodeviewRt.render")(
    function* (code: string, bindings?: Runtime.ProgramOptions["bindings"]) {
      ui.begin();
      const result = yield* session.eval(code, { bindings });

      if (!result.ok) return yield* new ViewError({ message: result.error.message });
    },
    Effect.onExit((exit) => Effect.sync(() => ui.finish(Exit.isSuccess(exit)))),
  );

  return {
    start: render(program, { icons }),
    click: (id: number) => render("await view.click(id)", { id }),
    rerender: render("view.refresh()"),
    root: ui.root,
    dispose: ui.dispose,
  };
}

function tool<Args, A, E>(
  schema: Schema.Decoder<Args>,
  run: (args: Args) => Effect.Effect<A, E>,
  options?: { type: "async" },
) {
  const decode = Schema.decodeUnknownEffect(schema);

  return Host.fn((args) => Effect.flatMap(decode(args), run), options);
}

export * as CodeviewRt from "./codeview-rt";
