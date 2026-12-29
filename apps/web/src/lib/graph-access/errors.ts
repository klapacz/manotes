import { Data } from "effect";

export class LocalGraphNotFoundError extends Data.TaggedError(
  "GraphAccess.LocalGraphNotFoundError",
)<{
  localGraphId: string;
}> {}

export class LocalGraphAlreadySyncedError extends Data.TaggedError(
  "GraphAccess.LocalGraphAlreadySyncedError",
)<{
  localGraphId: string;
}> {}

export class GraphInUse extends Data.TaggedError("GraphAccess.GraphInUse")<{
  localGraphId: string;
}> {}

export * as GraphAccessErrors from "./errors";
