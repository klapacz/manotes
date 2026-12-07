import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NodeServices } from "@effect/platform-node";
import { McpToken } from "@manotes/shared/mcp/token";
import { ConfigProvider, Effect, Redacted, Result } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { CliConfig } from "./cli.config";

describe("CliConfig.RelayUrl", () => {
  it("extracts origin and token from a valid relay URL and round-trips", async () => {
    const token = McpToken.encodeSync({ version: 0, accountId: "acc-1", graphId: "graph-42" });
    const raw = `https://manotes.example/relay/${token}`;

    const parsed = await Effect.runPromise(CliConfig.decodeRelayUrl(raw));

    expect(parsed.origin).toBe("https://manotes.example");
    expect(parsed.pathname[1].graphId).toBe("graph-42");
    expect(CliConfig.encodeRelayUrl(parsed)).toBe(raw);
  });

  it("rejects non-relay paths, extra segments, and malformed tokens", async () => {
    const token = McpToken.encodeSync({ version: 0, accountId: "acc-1", graphId: "graph-42" });

    for (const raw of [
      `https://manotes.example/mcp/${token}`,
      `https://manotes.example/relay/${token}/extra`,
      "https://manotes.example/relay/not-a-token",
      "ftp://manotes.example/relay/abc",
      "not-a-url",
    ]) {
      const result = await Effect.runPromise(CliConfig.decodeRelayUrl(raw).pipe(Effect.result));
      expect(Result.isFailure(result)).toBe(true);
    }
  });
});

describe("CliConfig storage", () => {
  it("saves multiple named graphs with 0600 permissions and loads them by name", async () => {
    await withTempConfigHome(async (configHome, provider) => {
      const tokenA = McpToken.encodeSync({ version: 0, accountId: "acc-1", graphId: "g-a" });
      const tokenB = McpToken.encodeSync({ version: 0, accountId: "acc-1", graphId: "g-b" });
      const urlA = `https://manotes.example/relay/${tokenA}`;
      const urlB = `https://manotes.example/relay/${tokenB}`;
      const keyA = new Uint8Array(32).fill(1);
      const keyB = new Uint8Array(32).fill(2);

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* CliConfig.saveGraph("manotes", {
            url: yield* CliConfig.decodeRelayUrl(urlA),
            key: Redacted.make(keyA),
          });
          yield* CliConfig.saveGraph("personal", {
            url: yield* CliConfig.decodeRelayUrl(urlB),
            key: Redacted.make(keyB),
          });

          const loadedA = yield* CliConfig.getGraph("manotes");
          const loadedB = yield* CliConfig.getGraph("personal");

          expect(CliConfig.encodeRelayUrl(loadedA.url)).toBe(urlA);
          expect(Redacted.value(loadedA.key)).toEqual(keyA);
          expect(CliConfig.encodeRelayUrl(loadedB.url)).toBe(urlB);
          expect(Redacted.value(loadedB.key)).toEqual(keyB);
        }).pipe(Effect.provide(ConfigProvider.layer(provider)), Effect.provide(NodeServices.layer)),
      );

      const fileStat = await stat(path.join(configHome, "manotes", "config.json"));
      expect(fileStat.mode & 0o777).toBe(0o600);
    });
  });

  it("fails with GraphNotFoundError for an unknown graph name", async () => {
    await withTempConfigHome(async (_configHome, provider) => {
      const result = await Effect.runPromise(
        CliConfig.getGraph("missing").pipe(
          Effect.provide(ConfigProvider.layer(provider)),
          Effect.provide(NodeServices.layer),
          Effect.result,
        ),
      );

      expect(Result.isFailure(result)).toBe(true);

      if (!Result.isFailure(result)) return;
      expect(result.failure).toBeInstanceOf(CliConfig.GraphNotFoundError);
      expect(result.failure.message).toContain('Graph "missing" is not configured');
    });
  });
});

async function withTempConfigHome(
  run: (configHome: string, provider: ConfigProvider.ConfigProvider) => Promise<void>,
) {
  const dir = await mkdtemp(path.join(tmpdir(), "manotes-cli-config-"));
  const provider = ConfigProvider.fromUnknown({ XDG_CONFIG_HOME: dir });

  try {
    await run(dir, provider);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
