import { Schema } from "effect";

export const Target = Schema.TaggedUnion({
  client: { readonly: Schema.Literal(false) },
  main: { readonly: Schema.Literal(true) },
});

export type Target = typeof Target.Type;

export const client = Target.cases.client.make({ readonly: false });

export const main = Target.cases.main.make({ readonly: true });

export const Upload = Schema.Struct({
  name: Schema.NonEmptyString,
  filename: Schema.NonEmptyString,
  bytes: Schema.Uint8ArrayFromBase64,
});

export type Upload = typeof Upload.Type;

export const Download = Schema.Struct({
  path: Schema.NonEmptyString,
  bytes: Schema.Uint8ArrayFromBase64,
});

export type Download = typeof Download.Type;

export const RequestPayload = Schema.Struct({
  target: Target,
  source: Schema.String,
  uploads: Schema.optional(Schema.Array(Upload)),
});

export const RequestPayloadFromJson = Schema.fromJsonString(RequestPayload);

export const AnswerPayload = Schema.Struct({
  output: Schema.Array(Schema.String),
  error: Schema.NullOr(Schema.String),
  value: Schema.optional(Schema.Json),
  downloads: Schema.optional(Schema.Array(Download)),
});

export const AnswerPayloadFromJson = Schema.fromJsonString(AnswerPayload);

export type AnswerPayload = typeof AnswerPayload.Type;

export const HttpRequest = Schema.Struct({
  requestId: Schema.NonEmptyString,
  envelope: Schema.NonEmptyString,
});

export type HttpRequest = typeof HttpRequest.Type;

export const HttpResponse = Schema.Struct({
  envelope: Schema.NonEmptyString,
});

export const HttpError = Schema.Struct({
  error: Schema.String,
});

export function requestAad(requestId: string): string {
  return `request:${requestId}`;
}

export function answerAad(requestId: string): string {
  return `answer:${requestId}`;
}

export * as McpRelay from "./relay";
