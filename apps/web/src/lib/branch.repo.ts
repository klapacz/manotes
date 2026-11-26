import { DB } from "@manotes/shared/db.service";
import { Context, Effect, Layer } from "effect";
import { Query } from "effect-qb";
import { Tables } from "./db.tables";

export class Service extends Context.Service<Service>()("BranchRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* DB.Service;

    const create = Effect.fn("BranchRepo.create")(function* (branch: Tables.Branch) {
      yield* db.execute(Query.insert(Tables.branches, branch));
    });

    const deleteByName = Effect.fn("BranchRepo.deleteByName")(function* (name: string) {
      yield* db.execute(
        Query.delete(Tables.branches).pipe(Query.where(Query.eq(Tables.branches.name, name))),
      );
    });

    return {
      create,
      deleteByName,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(DB.Service.layer));
}

export * as BranchRepo from "./branch.repo";
