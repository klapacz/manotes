import { Schema } from "effect";

export const RequestPayload = Schema.Struct({
  script: Schema.String,
});

export const RequestPayloadFromJson = Schema.fromJsonString(RequestPayload);

export const AnswerPayload = Schema.Struct({
  output: Schema.Array(Schema.String),
  error: Schema.NullOr(Schema.String),
  value: Schema.optional(Schema.Json),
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
