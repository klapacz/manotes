import { Context, Data, Effect, Layer, Option } from "effect";
import { EffectOption } from "./effect/effect-option";
import { OpGraph } from "./op-graph";
import type { OplogTables } from "./oplog.tables";

export type Create = Omit<OplogTables.NewEditInput, "branchId">;

type Graph = typeof OpGraph.Service.Service;

export type Writer = {
  readonly create: (input: Create) => ReturnType<Graph["edit"]>;
};

export class Service extends Context.Service<Service, Writer>()("OpLogWriter.Service") {}

export class ReadOnlyError extends Data.TaggedError("OpLogWriter.ReadOnlyError")<{}> {
  override get message() {
    return "This branch is read-only.";
  }
}

export const isWritable = Effect.serviceOption(Service).pipe(Effect.map(Option.isSome));

export const require = Effect.serviceOption(Service).pipe(
  EffectOption.getOrEffect(() => new ReadOnlyError()),
);

export const main = Layer.effect(
  Service,
  Effect.gen(function* () {
    const graph = yield* OpGraph.Service;

    return Service.of({
      create: (input) => graph.edit({ ...input, branchId: OpGraph.mainBranchId }),
    });
  }),
).pipe(Layer.provide(OpGraph.Service.layer));

export * as OpLogWriter from "./op-log-writer.service";
