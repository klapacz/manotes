import { NodeCrypto, NodeServices } from "@effect/platform-node";
import * as Api from "@manotes/api";
import { McpRelay } from "@manotes/api/mcp/relay";
import * as Model from "@manotes/model";
import { DB } from "@manotes/shared/db.service";
import { ExecuteApi } from "@manotes/shared/execute-api";
import { ExecuteScript } from "@manotes/shared/execute-script";
import { Effect, Schema } from "effect";
import { Reactivity } from "effect/reactivity";
import { assert, describe, expect, it, vi } from "vite-plus/test";
import { createBot } from "../../client/examples/bots/new";
import { BotSetup } from "../../client/examples/bots/setup";
import { listInstructions } from "../../client/examples/bots/sync";
import { AtomicScript } from "../../client/src/atomic-script";
import type { Manotes } from "../../client/src/manotes";
import { NodeTestRuntime } from "./node-runtime";

const client = Effect.gen(function* () {
  const api = yield* ExecuteApi.makeApi();

  const manotes: typeof Manotes.Service.Service = {
    atomic: (options) => {
      return Effect.gen(function* () {
        const source = yield* AtomicScript.serialize(options);

        const value = yield* ExecuteScript.run(
          source,
          "bots.js",
          api,
          NodeTestRuntime.unexpectedDownload,
        ).pipe(
          Effect.provideService(ExecuteScript.Sandbox, NodeTestRuntime.nodeSandbox),
          Effect.orDie,
        );

        return yield* Schema.decodeUnknownEffect(options.output)(value);
      });
    },
  };

  return manotes;
});

const setup = Effect.gen(function* () {
  const manotes = yield* client;

  return yield* BotSetup.run(manotes, BotSetup.Mode.Setup());
});

describe("bots setup", () => {
  it("creates missing definitions once and reuses both pairs of same-named records", async () => {
    await run(
      Effect.gen(function* () {
        const manotes = yield* client;
        const atomic = vi.spyOn(manotes, "atomic");
        const first = yield* BotSetup.run(manotes, BotSetup.Mode.Setup());
        expect(atomic).toHaveBeenCalledTimes(2);

        atomic.mockClear();
        const second = yield* BotSetup.run(manotes, BotSetup.Mode.Setup());
        expect(atomic).toHaveBeenCalledOnce();
        expect(second).toEqual(first);
      }),
    );
  });

  it("reports missing definitions without creating them during lookup", async () => {
    await run(
      Effect.gen(function* () {
        const manotes = yield* client;
        const atomic = vi.spyOn(manotes, "atomic");

        const error = yield* Effect.flip(
          BotSetup.run(manotes, BotSetup.Mode.Lookup({ target: McpRelay.client })),
        );

        expect(error.message).toContain("Run bots setup");
        expect(atomic).toHaveBeenCalledOnce();
        const first = yield* BotSetup.run(manotes, BotSetup.Mode.Setup());

        const lookup = yield* BotSetup.run(
          manotes,
          BotSetup.Mode.Lookup({ target: McpRelay.client }),
        );

        expect(lookup).toEqual(first);
      }),
    );
  });

  it("reuses Kind and ignores a Bot option belonging to another enum", async () => {
    await run(
      Effect.gen(function* () {
        yield* executeScript(`
          const makeEnum = (title) => api.createRecord({ _tag: "prop", prop_type: "enum" }, [
            { kind: "body.append", markdown: "# " + title },
          ]);
          await makeEnum("Kind");
          const other = await makeEnum("Other");
          await api.createRecord({ _tag: "owned", owned_type: "enum_option", owned_parent: other }, [
            { kind: "body.append", markdown: "# Bot" },
          ]);
        `);

        const { kind, bot } = yield* setup;
        const api = yield* ExecuteApi.makeApi();
        const records = yield* Effect.promise(() => api.list());
        const options = records.filter(Api.Record.guards.owned);
        expect(options.find((record) => record.id === bot)?.owned_parent).toBe(kind);
        expect(records.filter((record) => record.title === "Kind")).toHaveLength(1);
      }),
    );
  });

  it("rejects conflicting presets and duplicate definitions", async () => {
    await run(
      Effect.gen(function* () {
        yield* setup;
        yield* executeScript(`
          const [preset] = await api.list({ filter: [{ _tag: "cmp", val: ["_tag", "=", "preset"] }] });
          await api.editRecord(preset.id, [{ kind: "preset_filter.set", value: [] }]);
        `);
        const conflict = yield* Effect.flip(setup);
        expect(conflict.message).toContain("Invalid Bots");

        yield* executeScript(`
          await api.createRecord({ _tag: "prop", prop_type: "enum" }, [
            { kind: "body.append", markdown: "# Kind" },
          ]);
        `);
        const duplicate = yield* Effect.flip(setup);
        expect(duplicate.message).toContain("Duplicate Kind");
      }),
    );
  });

  it("skips the write when a later definition conflicts", async () => {
    await run(
      Effect.gen(function* () {
        yield* executeScript(`
          await api.createRecord({ _tag: "prop", prop_type: "enum" }, [
            { kind: "body.append", markdown: "# Path" },
          ]);
        `);
        const manotes = yield* client;
        const atomic = vi.spyOn(manotes, "atomic");
        const error = yield* Effect.flip(BotSetup.run(manotes, BotSetup.Mode.Setup()));
        expect(error.message).toContain("Invalid Path");
        expect(atomic).toHaveBeenCalledOnce();
      }),
    );
  });
});

describe("listInstructions", () => {
  it.each([McpRelay.main, McpRelay.client])(
    "reads definitions and instructions from $_tag",
    async (target) => {
      await run(
        Effect.gen(function* () {
          yield* setup;
          const manotes = yield* client;
          const atomic = vi.spyOn(manotes, "atomic");
          yield* listInstructions(manotes, target);
          expect(atomic.mock.calls.map(([options]) => options.target)).toEqual([target, target]);
        }),
      );
    },
  );

  it("fails locally when instructions have no Bot link", async () => {
    await run(
      Effect.gen(function* () {
        const manotes = yield* client;
        const definitions = yield* BotSetup.run(manotes, BotSetup.Mode.Setup());
        const api = yield* ExecuteApi.makeApi();

        yield* Effect.promise((signal) => {
          return api.createRecord(
            Api.CreateNoteInit.make({}),
            [
              { kind: "body.append", markdown: "# Unlinked" },
              {
                kind: "prop.set",
                propId: definitions.kind,
                value: Model.PropValue.cases.enum.make({ val: definitions.instructions }),
              },
            ],
            signal,
          );
        });

        const error = yield* Effect.flip(listInstructions(manotes, McpRelay.client));
        expect(error.message).toContain("Missing or invalid Bot link on Unlinked");
      }),
    );
  });
});

describe("bots new", () => {
  it("creates a linked pair once with grouped settings and a memory stream", async () => {
    await run(
      Effect.gen(function* () {
        const definitions = yield* setup;
        const name = "Research & Development";
        const path = "/Users/kornel/.local/share/bots/research";

        const create = AtomicScript.serialize({
          run: createBot,
          input: { definitions, name, path, graph: "manotes" },
        }).pipe(Effect.flatMap(executeScript));

        yield* create;
        const error = yield* Effect.flip(create);
        expect(error.message).toContain("already exists");

        const api = yield* ExecuteApi.makeApi();
        const records = yield* Effect.promise(() => api.list());
        const pages = records.filter((record) => record.title === name);
        expect(pages).toHaveLength(2);
        const bot = pages.find((page) => page.markdown.includes("](stream:"));
        const instructions = pages.find((page) => page.props.groups.length > 0);
        assert(bot && instructions);
        expect(bot.markdown).toContain(`(./${instructions.id}.md)`);
        expect(instructions.markdown).toContain(bot.id);
        expect(instructions.markdown).toContain(instructions.id);
        expect(instructions.markdown).toContain("bots-cli");

        const manotes = yield* client;
        const files = yield* listInstructions(manotes, McpRelay.client);

        expect(files).toEqual([
          { botId: bot.id, title: name, path, markdown: instructions.markdown },
        ]);

        const props = instructions.props.groups[0]?.props;
        const link = props?.find((entry) => entry.propId === definitions.botLink);
        const directory = props?.find((entry) => entry.propId === definitions.path);
        expect(link?.value.state).toEqual(
          Api.ValueState.cases.Valid.make({
            value: Model.PropValue.cases.link.make({ val: bot.id }),
          }),
        );
        expect(directory?.value.state).toEqual(
          Api.ValueState.cases.Valid.make({
            value: Model.PropValue.cases.text.make({ val: path }),
          }),
        );
      }),
    );
  });
});

function executeScript(source: string) {
  return Effect.gen(function* () {
    const api = yield* ExecuteApi.makeApi();

    return yield* ExecuteScript.run(
      source,
      "bots.js",
      api,
      NodeTestRuntime.unexpectedDownload,
    ).pipe(Effect.provideService(ExecuteScript.Sandbox, NodeTestRuntime.nodeSandbox));
  });
}

function run(program: Effect.Effect<void, unknown, Effect.Services<typeof setup>>) {
  return Effect.runPromise(
    program.pipe(
      Effect.provide(NodeTestRuntime.runtimeLayer),
      Effect.provideService(DB.Config, {
        localGraphId: "bots",
        databasePath: ":memory:",
        oplogDatabasePath: ":memory:",
      }),
      Effect.provide(NodeServices.layer),
      Effect.provide(NodeCrypto.layer),
      Effect.provide(Reactivity.layer),
      Effect.scoped,
    ),
  );
}
