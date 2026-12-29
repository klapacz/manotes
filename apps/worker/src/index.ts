import { SecureRandom } from "effect/crypto";
import { DevEnv } from "@manotes/shared/dev-env";
import { PortSchema } from "@manotes/shared/schema/port";
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Output from "alchemy/Output";
import { Effect, Layer } from "effect";
import { HttpMiddleware, HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { AuthService } from "./auth/auth.ts";
import { EmailService } from "./auth/email.ts";
import { OtpService } from "./auth/otp.ts";
import { SessionKvService } from "./auth/session-kv.ts";
import { DevSeed } from "./dev-seed.ts";
import { Routes } from "./routes.ts";

const layerCloudflareBindings = Layer.mergeAll(
  Cloudflare.KV.ReadWriteNamespaceBinding,
  Cloudflare.R2.ReadWriteBucketBinding,
  Cloudflare.Email.SendBinding,
);

const layerAppServices = AuthService.layer.pipe(
  Layer.provide(Layer.mergeAll(EmailService.layer, OtpService.layer)),
  Layer.provideMerge(SessionKvService.layer),
  Layer.provideMerge(layerCloudflareBindings),
  Layer.provide(SecureRandom.layerWebCrypto),
);

const corsMiddleware = HttpMiddleware.cors({
  allowedOrigins: () => true,
  allowedMethods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
  credentials: true,
  maxAge: 86400,
});

const corsLayer = HttpRouter.middleware(
  (httpApp) => {
    return Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      if (request.headers.upgrade?.toLowerCase() === "websocket") return yield* httpApp;

      return yield* corsMiddleware(httpApp);
    });
  },
  { global: true },
);

export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  {
    main: import.meta.filename,
    dev: {
      host: "127.0.0.1",
      port: PortSchema.decode(process.env[DevEnv.names.apiPort]) ?? 3000,
      strictPort: true,
    },
    routes: Output.fromEffect(
      Alchemy.Stage.useSync((stage) => {
        return stage === "dust"
          ? [
              { pattern: "dust.manotes.dev/api*", zoneName: "manotes.dev" },
              { pattern: "dust.manotes.dev/mcp*", zoneName: "manotes.dev" },
              { pattern: "dust.manotes.dev/relay/*", zoneName: "manotes.dev" },
            ]
          : undefined;
      }),
    ),
    // Disable public workers.dev and version-preview URLs; keep the custom route.
    workersDev: false,
  },
  Effect.gen(function* () {
    // The router layers only register handler closures and provide pure services, so no
    // scoped resources escape initialization. Alchemy still supplies each request's Scope.
    return {
      fetch: yield* Layer.mergeAll(Routes.layer, DevSeed.layer).pipe(
        Layer.provide(corsLayer),
        Layer.provide(HttpServer.layerServices),
        HttpRouter.toHttpEffect,
        Effect.scoped,
      ),
    };
  }).pipe(Effect.provide(layerAppServices)),
) {}
