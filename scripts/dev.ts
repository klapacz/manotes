import { fileURLToPath } from "node:url";
import { Base64Url } from "effect/encoding";
import { SecureRandom } from "effect/crypto";
import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";
// Bootstrap must load before the shared package has been built.
import { DevEnv } from "../packages/shared/src/dev-env.ts";
import { DevPorts } from "./dev-ports.ts";
import { DevStage } from "./dev-stage.ts";
import { DevCmd } from "./dev-cmd.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

export const cli = Command.make(
  "dev",
  {
    extension: Flag.Boolean("extension").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Also run the browser extension dev server."),
    ),
    seedType: Flag.Literals("seed-type", ["demo"]).pipe(Flag.optional),
  },
  ({ extension, seedType }) => launch(extension, seedType),
).pipe(Command.withDescription("Run Manotes in the current Jujutsu workspace through Portless."));

// Stage selection and builds must happen before Alchemy imports the stack.
// A resource inside that stack cannot bootstrap its own stage or build inputs.
const launch = Effect.fn("Dev.launch")(function* (
  extension: boolean,
  seedType: Option.Option<"demo">,
) {
  const { workspace, stage } = yield* DevStage.get(root);

  for (const task of ["@manotes/shared#build", "@manotes/sql-sqlite-wasm#build"]) {
    yield* DevCmd.run({ cwd: root, command: "vp", args: ["run", "--cache", task] });
  }

  const ports = yield* DevPorts.reservePorts();
  const random = yield* SecureRandom.SecureRandom;

  const env = {
    ...process.env,
    [DevEnv.names.stage]: stage,
    [DevEnv.names.webPort]: String(ports.web),
    [DevEnv.names.apiPort]: String(ports.api),
    [DevEnv.names.extensionPort]: String(ports.extension),
    [DevEnv.names.seedType]: Option.getOrElse(seedType, () => ""),
    [DevEnv.names.seedId]: yield* random.uuidV4(),
    [DevEnv.names.seedSecret]: Option.isSome(seedType)
      ? Base64Url.encode(yield* random.randomBytes(32))
      : "",
  };

  const packages = [
    "@manotes/model",
    "@manotes/api",
    "@manotes/effect-qb-sqlite",
    "@manotes/shared",
    "@manotes/sql-sqlite-wasm",
    "@manotes/worker",
  ];

  if (extension) packages.push("@manotes/extension");

  // Portless supplies PORTLESS_URL directly to the tasks, including Vite's config.
  const portless = fileURLToPath(new URL("./cli.js", import.meta.resolve("portless")));

  yield* DevCmd.run({
    cwd: root,
    // Use the launcher's Node binary rather than resolving another one from PATH.
    command: process.execPath,
    args: [
      portless,
      `${workspace}.manotes`,
      "--app-port",
      String(ports.web),
      "vp",
      "run",
      "--parallel",
      "--log",
      "labeled",
      ...packages.flatMap((name) => ["--filter", name]),
      "dev",
    ],
    env,
  });
}, Effect.scoped);

export const main = Command.run(cli, { version: "0.0.0" });

if (import.meta.main) {
  NodeRuntime.runMain(
    main.pipe(Effect.provide(NodeServices.layer), Effect.provide(NodeCrypto.layer)),
  );
}
