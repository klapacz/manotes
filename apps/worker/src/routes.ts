import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Api from "@manotes/api";
import { SessionAuth } from "@manotes/shared/session/auth";
import { Effect, Layer, Option, pipe, Result, Schema } from "effect";
import { HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { AuthSession } from "./auth/session.ts";
import { McpRoutes } from "./mcp/routes.ts";
import { SessionRoutes } from "./session/routes.ts";
import GraphRegistryDurableObject from "./graph-registry/durable-object.ts";
import GraphSyncDurableObject from "./graph-sync/durable-object.ts";

const GraphIdParams = Schema.Struct({ graphId: Schema.NonEmptyString });

const FileParams = Schema.Struct({
  ...GraphIdParams.fields,
  ref: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

export const protectedRoutesLayer = HttpRouter.addAll(
  Effect.gen(function* () {
    const graphRegistryNS = yield* GraphRegistryDurableObject;
    const graphSyncNS = yield* GraphSyncDurableObject;
    const withSession = yield* AuthSession.RouterMiddleware;
    const bucket = yield* Cloudflare.R2.Bucket("RecordFiles");
    const files = yield* Cloudflare.R2.ReadWriteBucket(bucket);

    const fileRequest = Effect.fn("Routes.fileRequest")(function* () {
      const session = yield* SessionAuth.Current;

      const params = yield* HttpRouter.schemaPathParams(FileParams).pipe(Effect.option);

      if (Option.isNone(params)) return HttpServerResponse.empty({ status: 400 });
      const { graphId, ref } = params.value;
      const registry = yield* graphRegistryNS.getByName(session.accountId);
      const graph = yield* registry.getGraph({ graphId }).pipe(Effect.orDie);

      if (Option.isNone(graph)) return HttpServerResponse.empty({ status: 404 });

      const request = yield* HttpServerRequest.HttpServerRequest;
      const key = JSON.stringify([session.accountId, graphId, ref]);

      if (request.method === "GET") {
        const file = yield* files.get(key).pipe(Effect.orDie);

        if (!file) return HttpServerResponse.empty({ status: 404 });

        return HttpServerResponse.stream(file.body, {
          contentType: "application/octet-stream",
          headers: { "cache-control": "no-store" },
        });
      }

      // AES-GCM adds a 12-byte nonce and a 16-byte tag.
      const size = Number(request.headers["content-length"]);

      if (!Number.isSafeInteger(size) || size <= 28 || size > Api.maxFileSize + 28) {
        return HttpServerResponse.empty({ status: 413 });
      }

      const result = yield* files
        .put(key, request.stream, {
          onlyIf: new Headers({ "If-None-Match": "*" }),
          contentLength: size,
        })
        .pipe(Effect.orDie);

      return HttpServerResponse.empty({ status: result ? 201 : 412 });
    });

    const proxyToGraphRegistry = Effect.fn("Routes.proxyToGraphRegistry")(function* () {
      const session = yield* SessionAuth.Current;
      const request = yield* HttpServerRequest.HttpServerRequest;

      return yield* graphRegistryNS.fetch(session.accountId, request);
    });

    const proxyToGraphSync = Effect.fn("Routes.proxyToGraphSync")(function* ({
      params,
    }: {
      params: typeof GraphIdParams.Type;
    }) {
      const session = yield* SessionAuth.Current;
      const registry = yield* graphRegistryNS.getByName(session.accountId);
      const graph = yield* registry.getGraph({ graphId: params.graphId }).pipe(Effect.orDie);
      const request = yield* HttpServerRequest.HttpServerRequest;

      if (Option.isNone(graph)) {
        return HttpServerResponse.jsonUnsafe({ error: "Not found" }, { status: 404 });
      }

      if (request.headers.upgrade !== "websocket") {
        return HttpServerResponse.text("Expected Upgrade: websocket", { status: 426 });
      }

      const DO = graphSyncNS.getByName(JSON.stringify([session.accountId, params.graphId]));

      return yield* DO.fetch(request);
    });

    const pathParam = HttpRouter.schemaPathParams(GraphIdParams).pipe(
      Effect.result,
      Effect.flatMap(
        Effect.fnUntraced(function* (result) {
          if (Result.isSuccess(result)) return result.success;

          return yield* Effect.fail(
            new HttpServerError.HttpServerError({
              reason: new HttpServerError.RequestParseError({
                request: yield* HttpServerRequest.HttpServerRequest,
                cause: result.failure,
              }),
            }),
          );
        }),
      ),
    );

    return [
      HttpRouter.route("GET", "/api/files/:graphId/:ref", () => withSession(fileRequest())),
      HttpRouter.route("PUT", "/api/files/:graphId/:ref", () => withSession(fileRequest())),
      HttpRouter.route("POST", "/api/rpc/graph-registry", () => {
        return withSession(proxyToGraphRegistry());
      }),
      HttpRouter.route("*", "/api/sync/:graphId", () => {
        return withSession(
          pipe(
            pathParam,
            Effect.flatMap((params) => proxyToGraphSync({ params })),
          ),
        );
      }),
      HttpRouter.route("*", "/api/*", () => {
        return withSession(HttpServerResponse.json({ error: "Not found" }, { status: 404 }));
      }),
    ] as const;
  }),
);

export const layer = Layer.mergeAll(
  HttpRouter.add("GET", "/api/health", HttpServerResponse.jsonUnsafe({ ok: true })),
  HttpRouter.add("*", "/*", HttpServerResponse.empty({ status: 404 })),
  SessionRoutes.layer,
  McpRoutes.layer,
  protectedRoutesLayer,
);

export * as Routes from "./routes.ts";
