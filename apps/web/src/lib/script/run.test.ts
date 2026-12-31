import * as Model from "@manotes/model";
import { BrowserCrypto } from "@effect/platform-browser";
import { ClientBranch } from "@manotes/shared/client-branch.service";
import { ClientRecordRepo } from "@manotes/shared/client-record.repo";
import { ExecuteScript } from "@manotes/shared/execute-script";
import type { HostApi } from "@manotes/shared/execute-api";
import { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";
import { GraphSyncRelay } from "@manotes/shared/graph-sync/relay";
import { McpEncryption } from "@manotes/api/mcp/encryption";
import { McpRelay } from "@manotes/api/mcp/relay";
import { Console, Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { BranchService } from "../branch.service";
import { ScriptRelay } from "./relay";
import { ScriptRun } from "./run";

const mainApi = {
  list: vi.fn(),
  listProps: vi.fn(),
  editRecord: vi.fn(),
  createRecord: vi.fn(),
} satisfies HostApi;

const mockRun = vi.fn();

const mockReadFile = vi.fn();

const mockMain = vi.fn(() => Effect.succeed({ api: mainApi, readFile: mockReadFile }));

const mockOpen = vi.fn();

const mockPublish = vi.fn();

const mockRelease = vi.fn();

vi.mock("@manotes/shared/execute-script", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@manotes/shared/execute-script")>();

  return {
    ...actual,
    ExecuteScript: {
      ...actual.ExecuteScript,
      run: (...args: unknown[]) => mockRun(...args),
    },
  };
});

const mockBranchServiceLayer = Layer.succeed(
  BranchService.Service,
  BranchService.Service.of({
    main: mockMain,
    open: (input) => mockOpen(input),
  }),
);

const clientId = Model.RecordId.make("client-a");

const runScript = (source: string, label: string) => {
  return Effect.provide(
    ScriptRun.run({ clientId, access: [], source, label, target: McpRelay.client }),
    mockBranchServiceLayer,
  );
};

describe("ScriptRun.run", () => {
  const dummyApi: HostApi = {
    list: vi.fn(),
    listProps: vi.fn(),
    editRecord: vi.fn(),
    createRecord: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockOpen.mockReturnValue(
      Effect.acquireRelease(
        Effect.succeed({ api: dummyApi, readFile: mockReadFile, publish: mockPublish }),
        () => {
          return Effect.sync(mockRelease);
        },
      ),
    );
    mockPublish.mockReturnValue(Effect.void);
  });

  it.each([McpRelay.client, McpRelay.main])(
    "routes a $_tag request after matching the client key",
    async (target) => {
      mockRun.mockReturnValue(Effect.void);
      const otherId = Model.RecordId.make("client-b");
      const key = new Uint8Array(32).fill(2);

      const access = [Model.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "note"] })];

      const clients = Layer.succeed(ClientRecordRepo.Service, {
        listActive: () => {
          return Effect.succeed([
            { id: clientId, key: new Uint8Array(32).fill(1), access: [] },
            { id: otherId, key, access },
          ]);
        },
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const relay = yield* GraphSyncRelay.Handler;
          const requestId = "test-run";

          const envelope = yield* McpEncryption.encrypt({
            key,
            aad: McpRelay.requestAad(requestId),
            plaintext: JSON.stringify({ target, source: "await api.list()" }),
          });

          const answer = yield* relay.handle(
            new GraphSyncMessages.RelayRequest({
              requestId,
              envelope: Schema.encodeSync(McpEncryption.EnvelopeFromJson)(envelope),
            }),
          );

          expect(Option.isSome(answer)).toBe(true);
        }).pipe(
          Effect.provide(ScriptRelay.layer),
          Effect.provide(clients),
          Effect.provide(mockBranchServiceLayer),
          Effect.provide(BrowserCrypto.layer),
        ),
      );

      if (McpRelay.Target.guards.main(target)) {
        expect(mockRun).toHaveBeenCalledWith(
          "await api.list()",
          "agent",
          mainApi,
          expect.any(Function),
        );
        expect(mockMain).toHaveBeenCalledExactlyOnceWith(access);
        expect(mockOpen).not.toHaveBeenCalled();
        expect(mockPublish).not.toHaveBeenCalled();
      } else {
        expect(mockOpen).toHaveBeenCalledExactlyOnceWith({ clientId: otherId, access });
        expect(mockRun).toHaveBeenCalledWith(
          "await api.list()",
          "agent",
          dummyApi,
          expect.any(Function),
        );
      }
    },
  );

  it.each([true, false])("only returns downloads on success, success=%s", async (success) => {
    const bytes = new Uint8Array([0, 255, 1]);
    const id = Model.RecordId.make("file");
    const path = "./take.wav";
    mockReadFile.mockReturnValue(Effect.succeed(bytes));
    mockRun.mockImplementation((_source, _label, _api, download) => {
      return Effect.gen(function* () {
        yield* download(id, path);

        if (!success) return yield* Effect.fail(new Error("script failed"));
      });
    });

    const result = await Effect.runPromise(runScript("download", "agent"));
    expect(mockReadFile).toHaveBeenCalledWith(id);

    if (success) expect(result).toMatchObject({ error: null, downloads: [{ path, bytes }] });
    else expect(result).toEqual({ output: [], error: "script failed" });
  });

  it("publishes the branch and keeps a false return value separate from logs", async () => {
    const script = "console.log('hello world'); return false;";
    mockRun.mockImplementation((source: string, label: string, api: HostApi) => {
      return Effect.gen(function* () {
        expect(source).toBe(script);
        expect(label).toBe("agent");
        expect(api).toBe(dummyApi);

        yield* Console.log("first line");
        yield* Console.log("multiple", "tokens", 42);

        return false;
      });
    });

    const result = await Effect.runPromise(runScript(script, "agent"));

    expect(result).toEqual({
      output: ["first line", "multiple tokens 42"],
      error: null,
      value: false,
      downloads: [],
    });
    expect(mockOpen).toHaveBeenCalledWith({ clientId, access: [] });
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it("returns a write access error without the rejected script result", async () => {
    mockRun.mockReturnValue(Effect.succeed("discarded"));
    const denied = new ClientBranch.WriteAccessDenied();
    mockPublish.mockReturnValue(Effect.fail(denied));

    const result = await Effect.runPromise(runScript("edit", "agent"));
    expect(result).toEqual({ output: [], error: denied.message });
    expect(mockRelease).toHaveBeenCalledOnce();
  });

  it("returns empty output and null error when script produces no output", async () => {
    mockRun.mockImplementation(() => Effect.void);

    const result = await Effect.runPromise(runScript("const x = 1;", "test-script"));

    expect(result).toEqual({
      output: [],
      error: null,
      downloads: [],
    });
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it("catches ScriptExecutionError, releases the fork, and returns { output, error: message }", async () => {
    mockRun.mockImplementation(() => {
      return Effect.gen(function* () {
        yield* Console.log("log before error");

        return yield* Effect.fail(
          new ExecuteScript.ScriptExecutionError({
            scriptPath: "agent",
            message: "agent: ReferenceError: notDefined is not defined",
            cause: new Error("notDefined is not defined"),
          }),
        );
      });
    });

    const result = await Effect.runPromise(runScript("notDefined()", "agent"));

    expect(result).toEqual({
      output: ["log before error"],
      error: "agent: ReferenceError: notDefined is not defined",
    });
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it("releases the fork and does not catch non-execution errors (fails the run effect)", async () => {
    mockRun.mockImplementation(() => Effect.die(new Error("Unexpected crash")));

    await expect(Effect.runPromise(runScript("console.log(1)", "agent"))).rejects.toThrow(
      "Unexpected crash",
    );
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it("releases the fork if ExecuteApi.makeApi fails", async () => {
    mockOpen.mockReturnValue(
      Effect.acquireRelease(Effect.void, () => Effect.sync(mockRelease)).pipe(
        Effect.andThen(Effect.fail(new Error("Failed to initialize database API"))),
      ),
    );

    await expect(Effect.runPromise(runScript("console.log(1)", "agent"))).rejects.toThrow(
      "Failed to initialize database API",
    );
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it("releases the fork on interruption", async () => {
    const started = Deferred.makeUnsafe<void>();

    mockRun.mockImplementation(() => {
      return Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);

        return yield* Effect.never;
      });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runScript("while (true) {}", "agent"));
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
      }),
    );

    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it("releases the fork if publishing fails", async () => {
    mockRun.mockReturnValue(Effect.void);
    mockPublish.mockReturnValue(Effect.fail(new Error("Publish failed")));

    await expect(Effect.runPromise(runScript("const x = 1;", "agent"))).rejects.toThrow(
      "Publish failed",
    );
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it("releases the fork on interruption during publish", async () => {
    const publishing = Deferred.makeUnsafe<void>();

    mockRun.mockImplementation(() => Effect.void);
    mockPublish.mockImplementation(() => {
      return Effect.gen(function* () {
        yield* Deferred.succeed(publishing, undefined);

        return yield* Effect.never;
      });
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runScript("const x = 1;", "agent"));
        yield* Deferred.await(publishing);
        yield* Fiber.interrupt(fiber);
      }),
    );

    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });
});
