import * as Model from "@manotes/model";
import type * as Api from "@manotes/api";
import { type ExpressionAst, Query, type Scalar, Table, type Type } from "effect-qb";
import { RecordDateExpr } from "./record/date-expr.internal";
import { Filters } from "./record/filters";
import { RecordFilter } from "./record/filter";
import {
  Array,
  Effect,
  Layer,
  Option,
  Schema,
  Context,
  Struct,
  flow,
  identity,
  pipe,
  type Types,
} from "effect";
import { EffectDB } from "./effect-db";
import { DB } from "./db.service";
import { DBPredicates } from "./db.predicates.internal";
import { Tables } from "./db.tables";
import { nanoid } from "nanoid";
import { EffectOption } from "./effect/effect-option";
import type * as Sqlite from "effect-qb/sqlite";

type QueryError = Sqlite.Executor.SqliteExecutorError | Sqlite.Errors.SqliteReadQueryError;

export type ListRecord = Types.MergeRight<
  Omit<Tables.Record, "materializedYUpdate" | "lastAppliedLocalSeq" | "attrs_valid">,
  {
    readonly date: string;
    readonly props: readonly Pick<Tables.Prop, "path" | "propId" | "value">[];
    readonly rule_expects: readonly Pick<Tables.RuleExpect, "propId" | "value">[];
    readonly rulesMatched: readonly { readonly id: Model.RecordId }[];
  }
>;

export type ViewRecord = Pick<ListRecord, "id" | "title" | "props">;

export class Service extends Context.Service<Service>()("RecordRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* DB.Service;

    const create = Effect.fn("RecordRepo.create")(function* (
      values: Create,
    ): Effect.fn.Return<StoredRecord, QueryError | Schema.SchemaError | DB.NotFoundError> {
      const id = yield* Schema.decodeEffect(Model.RecordId)(values.id ?? nanoid());

      return yield* db
        .find(
          Query.insert(Tables.records).pipe(
            Query.from(
              DB.values(Tables.records, {
                id,
                title: values.title,
                content: values.content,
                text: values.text,
                materializedYUpdate: values.materializedYUpdate ?? null,
                createdAt: values.createdAt,
                updatedAt: values.updatedAt,
                lastAppliedLocalSeq: values.lastAppliedLocalSeq ?? 0,
              }),
            ),
            Query.returning(recordColumns),
          ),
        )
        .pipe(EffectOption.getOrEffect(() => new DB.NotFoundError()));
    });

    const updateById = Effect.fn("RecordRepo.updateById")(function* (
      id: Model.RecordId,
      values: Update,
    ): Effect.fn.Return<StoredRecord, QueryError | Schema.SchemaError | DB.NotFoundError> {
      return yield* db
        .find(
          Query.update(Tables.records, values).pipe(
            Query.where(Query.eq(Tables.records.id, id)),
            Query.returning(recordColumns),
          ),
        )
        .pipe(EffectOption.getOrEffect(() => new DB.NotFoundError()));
    });

    const updateAttrs = Effect.fn("RecordRepo.updateAttrs")(function* (opts: {
      readonly id: Model.RecordId;
      readonly columns: AttrsColumns;
    }) {
      yield* db.execute(
        Query.update(Tables.records, opts.columns).pipe(
          Query.where(Query.eq(Tables.records.id, opts.id)),
        ),
      );
    });

    const findById = Effect.fn("RecordRepo.findById")(function* (
      id: Model.RecordId,
      filter: Model.Filter = [],
    ): Effect.fn.Return<Option.Option<Record>, QueryError> {
      return yield* db.find(
        recordSelect.pipe(
          Query.from(Tables.records),
          Query.where(Query.eq(Tables.records.id, id)),
          Query.where(RecordFilter.filterPredicate(filter)),
        ),
      );
    });

    const findIdByTitle = Effect.fn("RecordRepo.findIdByTitle")(function* (title: string) {
      return yield* db.find(
        idSelect.pipe(
          Query.from(Tables.records),
          Query.where(Query.eq(Tables.records.title, title)),
          Query.orderBy(Tables.records.createdAt, "asc"),
          Query.orderBy(Tables.records.id, "asc"),
          Query.limit(1),
        ),
      );
    });

    const getById = Effect.fn("RecordRepo.getById")(function* (id: Model.RecordId) {
      return yield* findById(id).pipe(EffectOption.getOrEffect(() => new DB.NotFoundError()));
    });

    // Previews of outgoing [[link]] targets prime the record cache. They are optional:
    // a failed preview query must not prevent loading the record itself.
    const findOutgoingBacklinkPreviews = Effect.fn("RecordRepo.findOutgoingBacklinkPreviews")(
      function* (id: Model.RecordId, filter: Model.Filter = []) {
        return yield* db
          .query(
            previewSelect.pipe(
              Query.from(Tables.records),
              Query.innerJoin(
                Tables.backlinks,
                Query.eq(Tables.records.id, Tables.backlinks.targetId),
              ),
              Query.where(Query.eq(Tables.backlinks.sourceId, id)),
              Query.where(RecordFilter.filterPredicate(filter)),
            ),
          )
          .pipe(Effect.orElseSucceed(() => []));
      },
    );

    const findByIdWithBacklinks = Effect.fn("RecordRepo.findByIdWithBacklinks")(function* (
      id: Model.RecordId,
      filter: Model.Filter,
    ) {
      return yield* Effect.zipWith(
        findById(id, filter),
        findOutgoingBacklinkPreviews(id, filter),
        (record, backlinks) => {
          return record.pipe(
            Option.flatMap((record) => Option.some<RecordWithBacklinks>({ record, backlinks })),
          );
        },
        { concurrent: true },
      );
    });

    const findBootById = Effect.fn("RecordRepo.findBootById")(function* (id: Model.RecordId) {
      return yield* Effect.zipWith(
        db.find(
          bootSelect.pipe(Query.from(Tables.records), Query.where(Query.eq(Tables.records.id, id))),
        ),
        findOutgoingBacklinkPreviews(id),
        (record, backlinks) => {
          return record.pipe(
            Option.flatMap((record) => Option.some<BootResult>({ record, backlinks })),
          );
        },
        { concurrent: true },
      );
    });

    const findAllNotes: () => EffectDB.ReadResult<ReadonlyArray<Record>> = db.read(
      "RecordRepo.findAllNotes",
    )(() => {
      return recordSelect.pipe(
        Query.from(Tables.records),
        Query.where(Query.eq(Tables.records._tag, "note")),
        EffectDB.query,
      );
    });

    const savedProps = db.jsonArrayFrom(
      Query.select(Struct.pick(Tables.props, ["path", "propId", "value"])).pipe(
        Query.from(Tables.props),
        Query.where(Query.eq(Tables.props.recordId, Tables.records.id)),
        Query.orderBy(Tables.props.path),
        Query.orderBy(Tables.props.propId),
      ),
    );

    const list = Effect.fn("RecordRepo.list")(function* (
      opts: Api.ListOpts = {},
      metadata: RecordFilter.Metadata = {},
    ): Effect.fn.Return<readonly ListRecord[], QueryError> {
      const rules = metadata.rules ?? [];

      const matches = pipe(
        rules,
        Array.map((rule) => {
          return Query.and(
            Query.eq(matchingRule.id, rule.id),
            RecordFilter.filterPredicate(rule.rule_targets),
          );
        }),
        DBPredicates.orAllBalanced,
      );

      return yield* Query.select({
        ...Struct.pick(Tables.records, [
          "id",
          "_tag",
          "title",
          "content",
          "text",
          "createdAt",
          "updatedAt",
          "prop_type",
          "prop_default",
          "prop_targets",
          "owned_type",
          "owned_parent",
          "rule_storage",
          "rule_targets",
          "preset_filter",
          "preset_default",
        ]),
        date: RecordDateExpr.effectiveDate,
        props: savedProps,
        rule_expects: db.jsonArrayFrom(
          Query.select(Struct.pick(Tables.ruleExpects, ["propId", "value"])).pipe(
            Query.from(Tables.ruleExpects),
            Query.where(Query.eq(Tables.ruleExpects.ruleId, Tables.records.id)),
            Query.orderBy(Tables.ruleExpects.propId),
          ),
        ),
        rulesMatched: Query.select({ id: matchingRule.id }).pipe(
          Query.from(matchingRule),
          Query.where(matches),
          db.jsonArrayFrom,
        ),
      }).pipe(
        Query.from(Tables.records),
        Query.where(RecordFilter.filterPredicate(opts.filter ?? [], metadata)),
        opts.sort === "updated"
          ? Query.orderBy(Tables.records.updatedAt, "desc")
          : flow(
              Query.orderBy(RecordDateExpr.effectiveDate, "desc"),
              Query.orderBy(Tables.records.createdAt, "desc"),
            ),
        Query.orderBy(Tables.records.id, "asc"),
        opts.limit === undefined ? identity : Query.limit(opts.limit),
        db.query,
      );
    });

    const listLabels = Effect.fn("RecordRepo.listLabels")(function* (
      filter: Model.TargetFilter = [],
    ): Effect.fn.Return<readonly Pick<Tables.Record, "id" | "title" | "text">[], QueryError> {
      return yield* Query.select(Struct.pick(Tables.records, ["id", "title", "text"])).pipe(
        Query.from(Tables.records),
        Query.where(RecordFilter.filterPredicate(filter)),
        db.query,
      );
    });

    const listIds = Effect.fn("RecordRepo.listIds")(function* (input: {
      readonly filter: Model.Filter;
      readonly ids: Array.NonEmptyReadonlyArray<Model.RecordId>;
    }): Effect.fn.Return<readonly Model.RecordId[], QueryError> {
      return yield* Query.select({ id: Tables.records.id }).pipe(
        Query.from(Tables.records),
        Query.where(Query.in(Tables.records.id, ...input.ids)),
        Query.where(RecordFilter.filterPredicate(input.filter)),
        db.query,
        Effect.map((rows) => Array.map(rows, (row) => row.id)),
      );
    });

    const listViewRecords: (
      filter: Model.Filter,
      metadata: RecordFilter.Metadata,
    ) => EffectDB.ReadResult<ReadonlyArray<ViewRecord>> = db.read("RecordRepo.listViewRecords")((
      filter: Model.Filter,
      metadata: RecordFilter.Metadata,
    ) => {
      return Query.select({
        id: Tables.records.id,
        title: Tables.records.title,
        props: savedProps,
      }).pipe(
        Query.from(Tables.records),
        Query.where(RecordFilter.filterPredicate(filter, metadata)),
        Query.orderBy(RecordDateExpr.effectiveDate, "desc"),
        Query.orderBy(Tables.records.createdAt, "desc"),
        Query.orderBy(Tables.records.id, "asc"),
        EffectDB.query,
      );
    });

    const listStreamRecords = db.read("RecordRepo.listStreamRecords")((
      query: StreamListQuery,
      metadata: RecordFilter.Metadata = {},
    ) => {
      const plan = streamSelect.pipe(
        Query.from(Tables.records),
        Query.where(RecordFilter.filterPredicate(query.filter, metadata)),
      );

      const ordered =
        query.sort === "date"
          ? plan.pipe(
              Query.orderBy(RecordDateExpr.effectiveDate, "desc"),
              Query.orderBy(Tables.records.createdAt, "desc"),
            )
          : plan.pipe(Query.orderBy(Tables.records.updatedAt, "desc"));

      return ordered.pipe(EffectDB.query);
    });

    const findPreview = db.read("RecordRepo.findPreview")((filter: Model.Filter) => {
      return previewSelect.pipe(
        Query.from(Tables.records),
        Query.where(RecordFilter.filterPredicate(filter)),
        Query.limit(1),
        EffectDB.find,
      );
    });

    const searchPreview = db.read("RecordRepo.searchPreview")((filter: Model.Filter) => {
      return previewSelect.pipe(
        Query.from(Tables.records),
        Query.where(RecordFilter.filterPredicate(filter)),
        Query.where(Query.neq(Tables.records.text, "")),
        // Rank title matches first, then prioritize notes within each tier so non-note
        // records (properties, rules, presets, owned) don't crowd out notes before LIMIT 100.
        Query.orderBy(Query.case().when(RecordFilter.titleMatchPredicate(filter), 0).else(1)),
        Query.orderBy(Query.case().when(Query.eq(Tables.records._tag, "note"), 0).else(1)),
        Query.orderBy(Tables.records.createdAt, "desc"),
        Query.limit(100),
        EffectDB.query,
      );
    });

    return {
      create,
      updateById,
      updateAttrs,
      findById,
      findIdByTitle,
      getById,
      findByIdWithBacklinks,
      findBootById,
      findAllNotes,
      list,
      listLabels,
      listIds,
      listStreamRecords,
      listViewRecords,
      findPreview,
      searchPreview,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(DB.Service.layer));
}

const matchingRule = Table.alias(Tables.records, "matching_rule");

export type StoredRecord = Pick<Tables.Record, (typeof recordFields)[number]>;

export type Create = Types.MergeRight<
  StoredRecord,
  {
    readonly id?: Model.RecordId;
    readonly materializedYUpdate?: MaterializedYUpdate;
    readonly lastAppliedLocalSeq?: StoredRecord["lastAppliedLocalSeq"];
  }
>;

export type Update = Partial<Omit<StoredRecord, "id">>;

export type AttrsColumns = Pick<
  Tables.Record,
  | "_tag"
  | "prop_type"
  | "prop_default"
  | "prop_targets"
  | "owned_type"
  | "owned_parent"
  | "rule_storage"
  | "rule_targets"
  | "preset_filter"
  | "preset_default"
  | "attrs_valid"
>;

export type RecordWithBacklinks = {
  readonly record: Record;
  /** Previews of the record's outgoing [[link]] targets. */
  readonly backlinks: ReadonlyArray<Preview>;
};

export type BootResult = {
  readonly record: BootRecord;
  /** Previews of the record's outgoing [[link]] targets, for priming the record cache. */
  readonly backlinks: ReadonlyArray<Preview>;
};

export const bootResultEmpty = (): BootResult => ({
  record: {
    lastAppliedLocalSeq: 0,
    materializedYUpdate: null,
  },
  backlinks: [],
});

export type StreamListQuery = {
  readonly filter: Model.Filter;
  readonly sort: "date" | "updated";
};

const recordFields = [
  "id",
  "title",
  "content",
  "text",
  "materializedYUpdate",
  "createdAt",
  "updatedAt",
  "lastAppliedLocalSeq",
] as const;

// Explicit column and select types keep QB's JSON metadata nameable in emitted declarations.
const recordColumns: Pick<typeof Tables.records, (typeof recordFields)[number]> = Struct.pick(
  Tables.records,
  recordFields,
);

const recordProjection: typeof recordColumns & {
  readonly date: typeof RecordDateExpr.effectiveDate;
} = {
  ...recordColumns,
  date: RecordDateExpr.effectiveDate,
};

const recordSelect: ReturnType<typeof Query.select<typeof recordProjection>> =
  Query.select(recordProjection);

export type Record = Query.ResultRow<typeof recordSelect>;

export type MaterializedYUpdate = Record["materializedYUpdate"];

// Ordering/grouping metadata only — content and Yjs blobs would make every
// reactive re-query heavy and are served per record instead.
const streamSelect = Query.select({
  id: Tables.records.id,
  date: RecordDateExpr.effectiveDate,
  createdAt: Tables.records.createdAt,
  updatedAt: Tables.records.updatedAt,
});

/** Ordering/grouping metadata for stream lists; content stays out of list queries. */
export type Meta = Query.ResultRow<typeof streamSelect>;

const unarchivedSource = Query.select({ id: Tables.records.id }).pipe(
  Query.from(Tables.records),
  Query.where(Query.eq(Tables.records.id, Tables.backlinks.sourceId)),
  Query.where(RecordFilter.filterPredicate([Filters.aliases.unarchived.make()])),
);

const incomingLinks = Query.select({ id: Tables.backlinks.sourceId }).pipe(
  Query.from(Tables.backlinks),
  Query.where(Query.eq(Tables.backlinks.targetId, Tables.records.id)),
  Query.where(Query.exists(unarchivedSource)),
);

// Keep the EXISTS result boolean in the generated declarations, like RecordDateExpr.
type BacklinkFlag = Scalar.Scalar<
  boolean,
  ReturnType<typeof Type.boolean>,
  "never",
  "standard",
  "scalar",
  "records"
> & {
  readonly [ExpressionAst.TypeId]: ExpressionAst.ExistsNode;
};

const hasBacklinks: BacklinkFlag = Query.exists(incomingLinks);

const previewSelect = Query.select({
  hasBacklinks,
  id: Tables.records.id,
  _tag: Tables.records._tag,
  title: Tables.records.title,
  text: Tables.records.text,
  date: RecordDateExpr.effectiveDate,
  createdAt: Tables.records.createdAt,
  updatedAt: Tables.records.updatedAt,
});

export type Preview = Query.ResultRow<typeof previewSelect>;

const bootSelect = Query.select({
  materializedYUpdate: Tables.records.materializedYUpdate,
  lastAppliedLocalSeq: Tables.records.lastAppliedLocalSeq,
});

/** The editor loads this snapshot once, then follows visible edits. */
export type BootRecord = Query.ResultRow<typeof bootSelect>;

const idSelect = Query.select({ id: Tables.records.id });

export * as RecordRepo from "./record.repo";
