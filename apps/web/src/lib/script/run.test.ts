import { BrowserCrypto } from "@effect/platform-browser";
import { ClientRecordRepo } from "@manotes/shared/client-record.repo";
import { ExecuteScript } from "@manotes/shared/execute-script";
import type { Api } from "@manotes/shared/execute-api";
import { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";
import { GraphSyncRelay } from "@manotes/shared/graph-sync/relay";
import { McpEncryption } from "@manotes/shared/mcp/encryption";
import { McpRelay } from "@manotes/shared/mcp/relay";
import { RecordSchema } from "@manotes/shared/record.schema";
import { Console, Context, Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { BranchService } from "../branch.service";
import { ScriptRelay } from "./relay";
import { ScriptRun } from "./run";

const mockMakeApi = vi.fn();

const mockRun = vi.fn();

const mockFork = vi.fn();

const mockOpen = vi.fn();

const mockPublish = vi.fn();

const mockDiscard = vi.fn();

vi.mock("@manotes/shared/execute-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@manotes/shared/execute-api")>();

  return {
    ...actual,
    ExecuteApi: {
      ...actual.ExecuteApi,
      makeApi: (...args: unknown[]) => mockMakeApi(...args),
    },
  };
});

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
    fork: (...args) => mockFork(...args),
    open: (...args) => mockOpen(...args),
    publish: (...args) => mockPublish(...args),
    discard: (...args) => mockDiscard(...args),
  }),
);

const clientId = RecordSchema.Id.make("client-a");

const runScript = (source: string, label: string) => {
  return Effect.provide(ScriptRun.run({ clientId, source, label }), mockBranchServiceLayer);
};

describe("ScriptRun.run", () => {
  const dummyApi: Api = {
    list: vi.fn(),
    listProps: vi.fn(),
    editRecord: vi.fn(),
    createRecord: vi.fn(),
  };

  const dummyBranch = { name: "b_test123" };

  beforeEach(() => {
    vi.clearAllMocks();
    mockMakeApi.mockReturnValue(Effect.succeed(dummyApi));
    mockFork.mockReturnValue(Effect.succeed(dummyBranch));
    mockOpen.mockReturnValue(Effect.succeed(Context.empty()));
    mockPublish.mockReturnValue(Effect.void);
    mockDiscard.mockReturnValue(Effect.void);
  });

  it("routes a relay script to the client record whose key matched", async () => {
    mockRun.mockReturnValue(Effect.void);
    const otherId = RecordSchema.Id.make("client-b");
    const key = new Uint8Array(32).fill(2);

    const clients = Layer.succeed(ClientRecordRepo.Service, {
      listKeys: () => {
        return Effect.succeed([
          { id: clientId, key: new Uint8Array(32).fill(1) },
          { id: otherId, key },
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
          plaintext: JSON.stringify({ script: "await api.list()" }),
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

    expect(mockFork).toHaveBeenCalledExactlyOnceWith(otherId);
  });

  it("captures output printed via Console.log, publishes branch, and returns { output, error: null }", async () => {
    mockRun.mockImplementation((source: string, label: string, api: Api) => {
      return Effect.gen(function* () {
        expect(source).toBe("console.log('hello world')");
        expect(label).toBe("agent");
        expect(api).toBe(dummyApi);

        yield* Console.log("first line");
        yield* Console.log("multiple", "tokens", 42);
      });
    });

    const result = await Effect.runPromise(runScript("console.log('hello world')", "agent"));

    expect(result).toEqual({
      output: ["first line", "multiple tokens 42"],
      error: null,
    });
    expect(mockFork).toHaveBeenCalledWith(clientId);
    expect(mockOpen).toHaveBeenCalledWith(dummyBranch);
    expect(mockPublish).toHaveBeenCalledWith(dummyBranch);
    expect(mockDiscard).not.toHaveBeenCalled();
  });

  it("returns empty output and null error when script produces no output", async () => {
    mockRun.mockImplementation(() => Effect.void);

    const result = await Effect.runPromise(runScript("const x = 1;", "test-script"));

    expect(result).toEqual({
      output: [],
      error: null,
    });
    expect(mockPublish).toHaveBeenCalledWith(dummyBranch);
    expect(mockDiscard).not.toHaveBeenCalled();
  });

  it("catches ScriptExecutionError, discards branch, and returns { output, error: message }", async () => {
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
    expect(mockDiscard).toHaveBeenCalledWith(dummyBranch);
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it("discards branch and does not catch non-execution errors (fails the run effect)", async () => {
    mockRun.mockImplementation(() => Effect.die(new Error("Unexpected crash")));

    await expect(Effect.runPromise(runScript("console.log(1)", "agent"))).rejects.toThrow(
      "Unexpected crash",
    );
    expect(mockDiscard).toHaveBeenCalledWith(dummyBranch);
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it("discards branch if ExecuteApi.makeApi fails", async () => {
    mockMakeApi.mockReturnValue(Effect.fail(new Error("Failed to initialize database API")));

    await expect(Effect.runPromise(runScript("console.log(1)", "agent"))).rejects.toThrow(
      "Failed to initialize database API",
    );
    expect(mockDiscard).toHaveBeenCalledWith(dummyBranch);
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it("discards branch on interruption", async () => {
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

    expect(mockDiscard).toHaveBeenCalledWith(dummyBranch);
    expect(mockPublish).not.toHaveBeenCalled();
  });

  it("discards branch on interruption during publish", async () => {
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

    expect(mockPublish).toHaveBeenCalledWith(dummyBranch);
    expect(mockDiscard).toHaveBeenCalledWith(dummyBranch);
  });
});
