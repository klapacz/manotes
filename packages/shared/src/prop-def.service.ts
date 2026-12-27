import type * as Model from "@manotes/model";
import { Context, Effect, flow, Layer, Record } from "effect";
import { EffectDB } from "./effect-db";
import { BuiltinAttrs } from "./builtin-attrs";
import { PropRecordRepo } from "./prop-record.repo";

export class Service extends Context.Service<Service>()("PropDef.Service", {
  make: Effect.gen(function* () {
    const records = yield* PropRecordRepo.Service;

    const listDefs = flow(records.listDefs, EffectDB.mapResult(withBuiltins));

    return { listDefs };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(PropRecordRepo.Service.layer),
  );
}

export function asRecord(defs: readonly Model.PropDef[]) {
  return Record.fromIterableBy(defs, (def) => def.id);
}

function withBuiltins(defs: readonly Model.PropDef[]) {
  return [...BuiltinAttrs.defs, ...defs];
}

export * as PropDef from "./prop-def.service";
