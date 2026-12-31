import type * as Api from "@manotes/api";
import { Data, Effect, Schema } from "effect";

const encodeInput = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

export class UnsupportedCallbackError extends Data.TaggedError(
  "AtomicScript.UnsupportedCallbackError",
) {
  override get message() {
    return "Pass a JavaScript callback to run. Bound and native functions have no source to send.";
  }
}

/** Only the callback's source travels to Psychoscript. Pass values from the caller through input. */
export const serialize = Effect.fn("AtomicScript.serialize")(function* <
  Output,
  const Input extends Schema.Json | undefined = undefined,
>(options: {
  readonly input?: Input;
  readonly run: (api: Api.Methods, input: NoInfer<Input>) => Promise<Output>;
}) {
  const source = Function.prototype.toString.call(options.run);

  if (/\{\s*\[native code\]\s*\}$/.test(source)) return yield* new UnsupportedCallbackError();

  // An object method such as async run() needs the function keyword outside its object.
  const method = /^(async\s+)?(?!async\b|function\b)([\w$]+)\s*\(/;
  const callback = source.replace(method, "$1function $2(");

  if (options.input === undefined) return `return await (${callback})(api);`;

  const json = yield* encodeInput(options.input);

  // Parse JSON as data so keys such as "__proto__" keep their JSON semantics.
  return `return await (${callback})(api, JSON.parse(${JSON.stringify(json)}));`;
});

export * as AtomicScript from "./atomic-script";
