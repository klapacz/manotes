import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { NodeCrypto } from "@effect/platform-node";
import * as Api from "@manotes/api";
import { Console, Effect, FileSystem, Layer, Path, Schema } from "effect";
import { HttpClient } from "effect/http";
import { afterAll, describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import { Manotes } from "./manotes";
import { ClientRelay } from "./relay";
import { TestRelay } from "./test-relay";

const sandbox = new CodemodeSandbox({
  globals: [
    { name: "api.createRecord", spread: true, execute: () => "42" },
    { name: "api.editRecord", spread: true, execute: () => undefined },
  ],
});

afterAll(() => sandbox.close());

describe("Manotes.atomic", () => {
  it("sends a read-only main target inside the encrypted request", async () => {
    const manotes = await client(
      TestRelay.make((script, target) => {
        expect(script).toContain("api.list()");
        expect(target).toEqual(ClientRelay.targets.main);

        return Effect.succeed({ output: [], error: null, value: [] });
      }),
    );

    const records = await Effect.runPromise(
      manotes.atomic({
        target: ClientRelay.targets.main,
        output: Schema.Array(Api.Record),
        run: async (api) => api.list(),
      }),
    );

    expect(records).toEqual([]);
  });

  it("runs dependent calls in one relay request and decodes the returned value", async () => {
    const send = vi.fn(execute);
    const manotes = await client(TestRelay.make(send));
    const log = vi.fn();

    const create = manotes.atomic({
      input: { note: Api.CreateInit.members[0].make({}), title: "Instructions" },
      output: Schema.FiniteFromString,
      run: async (api, input) => {
        const id = await api.createRecord(input.note, []);
        await api.editRecord(id, [{ kind: "body.append", markdown: input.title }]);
        console.log(input.title);

        return id;
      },
    });

    const id = await Effect.runPromise(
      create.pipe(Effect.provideService(Console.Console, { ...console, log })),
    );

    expectTypeOf(id).toEqualTypeOf<number>();
    expect(id).toBe(42);
    expect(send).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith("Instructions");
  });

  it("accepts a script without a result for Schema.Void", async () => {
    const manotes = await client();

    const edit = manotes.atomic({
      output: Schema.Void,
      run: async (api) => api.editRecord("note", []),
    });

    expect(await Effect.runPromise(edit)).toBeUndefined();
  });

  it("forwards logs even when the script throws", async () => {
    const manotes = await client();
    const log = vi.fn();

    const edit = manotes.atomic({
      output: Schema.String,
      run: async () => {
        console.log("before failure");
        throw new Error("failed edit");
      },
    });

    const error = await Effect.runPromise(
      edit.pipe(Effect.provideService(Console.Console, { ...console, log }), Effect.flip),
    );

    expect(error).toBeInstanceOf(Manotes.ExecutionError);
    expect(error.message).toContain("failed edit");
    expect(log).toHaveBeenCalledWith("before failure");
  });

  it("reports invalid output separately after successful execution", async () => {
    const manotes = await client();

    const read = manotes.atomic({
      output: Schema.FiniteFromString,
      run: async () => "not a number",
    });

    const error = await Effect.runPromise(Effect.flip(read));

    expect(error).toBeInstanceOf(Manotes.OutputDecodeError);
    expect(error.cause).toBeInstanceOf(Schema.SchemaError);
  });

  it("preserves the relay error when the device is unavailable", async () => {
    const manotes = await client(TestRelay.offline);

    const list = manotes.atomic({
      output: Schema.Array(Api.Record),
      run: async (api) => api.list(),
    });

    const error = await Effect.runPromise(Effect.flip(list));

    expect(error).toBeInstanceOf(Manotes.TransportError);
    expect(error.cause).toBeInstanceOf(ClientRelay.RelayError);
    expect(error.message).toBe("No device is connected to this graph.");
  });
});

const execute = Effect.fnUntraced(function* (script: string) {
  const result = yield* Effect.promise(() => sandbox.execute(script));
  const output = result.output.flatMap((item) => (item.type === "text" ? [item.text] : []));

  if (!result.ok) return { output, error: result.error.message };

  const value = Schema.decodeUnknownSync(Schema.UndefinedOr(Schema.Json))(result.value);

  return { output, error: null, value };
});

function client(http = TestRelay.make(execute)) {
  const config = JSON.stringify({
    graphs: { demo: { url: TestRelay.rawUrl, key: Buffer.from(TestRelay.key).toString("base64") } },
  });

  const layer = Manotes.layer({ graph: "demo" }).pipe(
    Layer.provide([
      FileSystem.layerNoop({
        exists: () => Effect.succeed(true),
        readFileString: () => Effect.succeed(config),
      }),
      Path.layer,
      NodeCrypto.layer,
      Layer.succeed(HttpClient.HttpClient, http),
    ]),
  );

  return Effect.runPromise(Effect.service(Manotes.Service).pipe(Effect.provide(layer)));
}

function typeChecks(manotes: typeof Manotes.Service.Service) {
  manotes.atomic({
    target: ClientRelay.targets.main,
    output: Schema.Void,
    // @ts-expect-error main does not expose writes
    run: async (api) => api.editRecord("note", []),
  });

  manotes.atomic({
    output: Schema.FiniteFromString,
    // @ts-expect-error the callback must return the encoded string, not the decoded number
    run: async () => 1,
  });

  manotes.atomic({
    output: Schema.Array(Api.Record),
    // @ts-expect-error a record ID does not satisfy the output schema
    run: async () => "note",
  });
}

void typeChecks;
