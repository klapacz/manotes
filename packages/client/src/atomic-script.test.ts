import { Host, Runtime } from "psychoscript/effect";
import * as Api from "@manotes/api";
import { Effect, Result } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { AtomicScript } from "./atomic-script";

const edit = vi.fn();

const sandbox = Runtime.make({
  globals: () => ({
    api: {
      list: Host.fn(() => [], { type: "async" }),
      createRecord: Host.fn(() => "new-id", { type: "async" }),
      editRecord: Host.fn(edit, { type: "async" }),
    },
  }),
});

describe("AtomicScript.serialize", () => {
  it("uses a created record's ID in a later edit and returns a structured result", async () => {
    const script = await Effect.runPromise(
      AtomicScript.serialize({
        input: { note: Api.CreateInit.members[0].make({}), title: "Instructions" },
        run: async (api, input) => {
          const id = await api.createRecord(input.note, []);
          await api.editRecord(id, [{ kind: "body.append", markdown: input.title }]);

          return { id, title: input.title };
        },
      }),
    );

    const result = await Effect.runPromise(sandbox.execute(script));

    expect(result).toMatchObject({ ok: true, value: { id: "new-id", title: "Instructions" } });
    expect(edit).toHaveBeenCalledWith(
      ["new-id", [{ kind: "body.append", markdown: "Instructions" }]],
      expect.anything(),
    );
  });

  it("preserves JSON keys and script-like text in method shorthand", async () => {
    const input = {
      ["__proto__"]: { value: true },
      values: [null, 0, false, '"); throw new Error("oops"); //\n`${title}`'],
    };

    const script = await Effect.runPromise(
      AtomicScript.serialize({
        input,
        async run(_api, data) {
          return JSON.stringify(data);
        },
      }),
    );

    expect(await Effect.runPromise(sandbox.execute(script))).toMatchObject({
      ok: true,
      value: JSON.stringify(input),
    });
  });

  it("supports a method returning a promise without input", async () => {
    const script = await Effect.runPromise(
      AtomicScript.serialize({
        run(api) {
          return api.list();
        },
      }),
    );

    expect(await Effect.runPromise(sandbox.execute(script))).toMatchObject({ ok: true, value: [] });
  });

  it("runs a named function without access to the caller's closure", async () => {
    const localTitle = () => "Instructions";

    const script = await Effect.runPromise(
      AtomicScript.serialize({
        run: async function read() {
          return localTitle();
        },
      }),
    );

    expect(await Effect.runPromise(sandbox.execute(script))).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("ReferenceError") },
    });
  });

  it("rejects bound callbacks before sending a script", async () => {
    const run = async () => "local";

    const result = await Effect.runPromise(
      AtomicScript.serialize({ run: run.bind(null) }).pipe(Effect.result),
    );

    expect(result).toEqual(Result.fail(expect.any(AtomicScript.UnsupportedCallbackError)));
  });

  it("rejects non-finite numbers instead of silently turning them into null", async () => {
    const result = await Effect.runPromise(
      AtomicScript.serialize({
        input: { limit: Infinity },
        run: async (_api, input) => input,
      }).pipe(Effect.result),
    );

    expect(Result.isFailure(result)).toBe(true);
  });
});
