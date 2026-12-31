import * as Model from "@manotes/model";
import { DB } from "@manotes/shared/db.service";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { GraphSyncConfiguration } from "@manotes/shared/graph-sync/config";
import { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { GraphBackup } from "@manotes/shared/graph-backup/service";
import { OpGraph } from "@manotes/shared/op-graph";
import { OpRepo } from "@manotes/shared/oplog/op.repo";
import { OplogTables } from "@manotes/shared/oplog.tables";
import {
  Cause,
  DateTime,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Stream,
  SubscriptionRef,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { Reactivity } from "effect/reactivity";
import { TestClock } from "effect/testing";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { NodeTestRuntime } from "../../../packages/shared/test/node-runtime";
import { FileContent } from "../src/lib/file-content";
import { FileSyncCheckpointRepo } from "../src/lib/file-sync-checkpoint.repo";
import { FileSync } from "../src/lib/file-sync";
import { FileTransfer } from "../src/lib/file-transfer";
import type { DownloadStatus } from "../src/lib/graph.worker-rpc";
import { OPFS } from "../src/lib/opfs.service";
import { RecordFiles } from "../src/lib/record-files";

afterEach(() => vi.unstubAllGlobals());

it("keeps the first local file without reading either blob or writing again", async () => {
  const { close } = storage();
  const recordId = Model.RecordId.make("take");
  const original = new Blob(["take one"]);
  const replacement = new Blob(["take two"]);
  const readOriginal = vi.spyOn(original, "arrayBuffer");
  const readReplacement = vi.spyOn(replacement, "arrayBuffer");

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* RecordFiles.save({ recordId, file: original });
      yield* RecordFiles.save({ recordId, file: replacement });
      expect(yield* RecordFiles.read(recordId)).toBe(original);
      expect(readOriginal).not.toHaveBeenCalled();
      expect(readReplacement).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
    }).pipe(database("phone")),
  );
});

it("reports invalid sizes, missing files and failed transfers", async () => {
  const { network, transport } = storage();
  const recordId = Model.RecordId.make("take");
  const publish = FileSync.publish({ config, recordId });

  await Effect.runPromise(
    Effect.gen(function* () {
      const empty = yield* Effect.flip(RecordFiles.save({ recordId, file: new Blob() }));
      expect(empty).toBeInstanceOf(RecordFiles.InvalidFileSize);
      expect(empty).toMatchObject({ size: 0, message: expect.stringContaining("50 MB") });

      const missing = yield* Effect.flip(publish);
      expect(missing).toBeInstanceOf(RecordFiles.MissingFile);
      expect(missing._tag).toBe("RecordFiles.MissingFile");
      expect(missing).toMatchObject({
        recordId,
        message: expect.stringContaining("missing"),
      });
      expect(network).not.toHaveBeenCalled();

      const download = yield* Effect.flip(FileSync.download({ config, recordId }));
      expect(download).toBeInstanceOf(FileTransfer.DownloadFailed);
      expect(download._tag).toBe("FileTransfer.DownloadFailed");
      expect(download).toMatchObject({
        status: 404,
        message: expect.stringContaining("404"),
      });

      yield* RecordFiles.save({ recordId, file: new Blob(["take"]) });
      network.mockReturnValueOnce(new Response(null, { status: 503 }));
      const upload = yield* Effect.flip(publish);
      expect(upload).toBeInstanceOf(FileTransfer.UploadFailed);
      expect(upload._tag).toBe("FileTransfer.UploadFailed");
      expect(upload).toMatchObject({
        status: 503,
        message: expect.stringContaining("503"),
      });
    }).pipe(database("phone"), transport),
  );
});

it("keeps the first remote file without a retry GET and caches authenticated downloads", async () => {
  const { disk, remote, network, transport } = storage();
  const id = Model.RecordId.make("../a/b");

  const save = (localGraphId: string, file: Blob) => {
    return Effect.runPromise(RecordFiles.save({ recordId: id, file }).pipe(database(localGraphId)));
  };

  const read = (localGraphId: string) => {
    return Effect.runPromise(RecordFiles.read(id).pipe(database(localGraphId)));
  };

  const download = (localGraphId: string) => {
    return Effect.runPromise(
      FileSync.download({ config, recordId: id }).pipe(database(localGraphId), transport),
    );
  };

  const original = new Blob(["RIFF1234WAVEdata"]);
  const other = new Blob(["other"]);

  const publish = (localGraphId = "laptop") => {
    return Effect.runPromise(
      FileSync.publish({ config, recordId: id }).pipe(database(localGraphId), transport),
    );
  };

  await save("laptop", original);
  await publish();
  await publish();
  await save("another-device", other);
  await publish("another-device");
  expect(network.mock.calls.map(([, options]) => options.method)).toEqual(["PUT", "PUT", "PUT"]);
  expect(remote.size).toBe(1);
  const [ciphertext] = remote.values();
  expect(ciphertext?.size).toBe(original.size + 28);
  expect(await ciphertext?.text()).not.toContain("RIFF");
  network.mockClear();
  await expect(read("phone")).rejects.toThrow("missing on this device");
  expect(network).not.toHaveBeenCalled();
  disk.set("record-files/phone/file-..%2Fa%2Fb", new Blob());
  await download("phone");
  expect(network).toHaveBeenCalledTimes(1);
  expect(await (await read("phone")).text()).toBe(await original.text());

  for (const key of remote.keys()) remote.set(key, other);
  await expect(download("tablet")).rejects.toThrow();
  await expect(read("tablet")).rejects.toThrow("missing on this device");
  remote.clear();
  expect(await (await read("phone")).text()).toBe(await original.text());
  await expect(download("tablet")).rejects.toThrow();
  await expect(read("tablet")).rejects.toThrow("missing on this device");
});

const config = { mode: "cloud", graphId: "graph", graphKey: new Uint8Array(32).fill(7) } as const;

const database = (localGraphId: string) => {
  return Effect.provideService(DB.Config, {
    localGraphId,
    databasePath: ":memory:",
    oplogDatabasePath: ":memory:",
  });
};

const services = Layer.mergeAll(
  Layer.succeed(GraphSyncConfiguration.Config, config),
  OpRepo.Service.layer,
  OpGraph.Service.layer,
  GraphBackup.Service.layer,
  FileSyncCheckpointRepo.Service.layer,
).pipe(
  Layer.provideMerge(NodeTestRuntime.dbLayer),
  Layer.provide(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provide(Reactivity.layer),
);

it("downloads the original Web Crypto format even when the caller has an upload", async () => {
  const { remote, network, transport } = storage();
  const recordId = Model.RecordId.make("fixture");
  const input = { config, recordId, upload: new Blob(["unrelated"]) };

  // Original v1 Web Crypto output for bytes 00 80 ff with IV 00 through 0b.
  remote.set(
    "https://manotes.example/api/files/graph/3167f0eaffb530e7a7c3b07aa1d665941f6123d829c0bdc5f2cbd753f26e5a44",
    new Blob([Buffer.from("AAECAwQFBgcICQoLGAEWMfcJw5h2ibslsUadovGTLg==", "base64")]),
  );

  await Effect.runPromise(FileSync.download(input).pipe(database("phone"), transport));
  expect(network.mock.calls.map(([, options]) => options.method)).toEqual(["GET"]);
  const bytes = await Effect.runPromise(RecordFiles.readBytes(recordId).pipe(database("phone")));
  expect(bytes).toEqual(new Uint8Array([0, 128, 255]));
});

it("aborts a stalled response body at the download timeout without caching it", async () => {
  const { network, transport, disk } = storage();
  const recordId = Model.RecordId.make("stalled");
  const response = new Response(new ReadableStream());
  network.mockReturnValueOnce(response);

  await Effect.runPromise(
    Effect.gen(function* () {
      const download = yield* Effect.forkScoped(FileSync.download({ config, recordId }));
      yield* Effect.promise(() => vi.waitFor(() => expect(response.bodyUsed).toBe(true)));
      yield* TestClock.adjust("5 minutes");
      const error = yield* Effect.flip(Fiber.join(download));
      expect(Cause.isTimeoutError(error)).toBe(true);
      expect(network.mock.calls[0]?.[1].signal?.aborted).toBe(true);
      expect(disk.size).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), database("phone"), transport),
  );
});

it.each(["close", "abort"] as const)(
  "waits for OPFS %s after cancellation without a file lock",
  async (step) => {
    const { close, abort } = storage();
    const finishing = Promise.withResolvers<void>();

    if (step === "abort") {
      close.mockRejectedValueOnce(new DOMException("disk full", "QuotaExceededError"));
    }

    const finish = step === "close" ? close : abort;
    finish.mockReturnValueOnce(finishing.promise);
    const controller = new AbortController();
    const recordId = Model.RecordId.make("take");
    const save = RecordFiles.save({ recordId, file: new Blob(["take"]) }).pipe(database("phone"));
    const settled = vi.fn();
    const writing = Effect.runPromiseExit(save, { signal: controller.signal }).finally(settled);

    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
    finishing.resolve();
    expect(Exit.hasInterrupts(await writing)).toBe(true);
  },
);

it("preserves OPFS failures after aborting the write", async () => {
  const { close, abort } = storage();
  const cause = new DOMException("disk full", "QuotaExceededError");
  close.mockRejectedValueOnce(cause);
  const recordId = Model.RecordId.make("take");
  const save = RecordFiles.save({ recordId, file: new Blob(["take"]) }).pipe(database("phone"));
  const error = await Effect.runPromise(Effect.flip(save));
  expect(abort).toHaveBeenCalledOnce();
  expect(error).toBeInstanceOf(OPFS.Error);
  expect(error).toMatchObject({ cause });
});

it("round trips a missing draft file without changing the upload or the source graph", async () => {
  const { network, transport } = storage();
  const recordId = Model.RecordId.make("take");

  const encoded = await Effect.runPromise(
    Effect.gen(function* () {
      const graph = yield* OpGraph.Service;
      const backups = yield* GraphBackup.Service;
      yield* graph.upload({
        recordId,
        branchId: OplogTables.BranchId.make("draft"),
        payload: new Uint8Array([0, 0]),
        createdAt: DateTime.makeUnsafe(0),
      });

      const backup = yield* backups.exportBackup({
        sourceGraphDisplayName: "phone",
        readFile: RecordFiles.readForBackup,
      });

      expect(backup.files).toEqual([
        { recordId, bytes: new TextEncoder().encode("manotes:missing-file") },
      ]);
      expect(yield* RecordFiles.cached(recordId)).toEqual(Option.none());
      expect(network).not.toHaveBeenCalled();

      return yield* GraphBackupSchema.encodeFile(backup);
    }).pipe(Effect.provide(services), database("phone")),
  );

  await Effect.runPromise(
    Effect.gen(function* () {
      const backup = yield* GraphBackupSchema.decodeFile(encoded);
      const backups = yield* GraphBackup.Service;
      yield* backups.restore(backup, RecordFiles.restore);

      const ops = yield* OpRepo.Service;
      const restored = yield* ops.find().exec;
      expect(restored).toMatchObject([{ recordId, branchId: "draft" }]);
      expect(restored[0]?._tag).toBe("upload");
      yield* RecordFiles.restore(recordId, new Uint8Array([1]));
      const file = yield* RecordFiles.read(recordId);
      expect(yield* FileContent.isMissing(file)).toBe(true);

      yield* FileSync.publish({ config, recordId });
      yield* FileSync.download({ config, recordId }).pipe(database("tablet"));
      const received = yield* RecordFiles.read(recordId).pipe(database("tablet"));
      expect(yield* FileContent.isMissing(received)).toBe(true);
    }).pipe(Effect.provide(services), database("restored"), transport),
  );
});

it("recognizes only the exact placeholder bytes", async () => {
  const different = new Blob([new Uint8Array(FileContent.missing.length)]);
  const longer = new Blob([FileContent.missing, "extra"]);
  expect(await Effect.runPromise(FileContent.isMissing(different))).toBe(false);
  expect(await Effect.runPromise(FileContent.isMissing(longer))).toBe(false);
});

it("propagates read failures when exporting a file that exists", async () => {
  storage();
  const recordId = Model.RecordId.make("broken");
  const file = new Blob(["take"]);
  const cause = new Error("Cannot read");
  vi.spyOn(file, "arrayBuffer").mockRejectedValue(cause);

  await Effect.runPromise(
    Effect.gen(function* () {
      yield* RecordFiles.save({ recordId, file });
      const error = yield* Effect.flip(RecordFiles.readForBackup(recordId));
      expect(error).toMatchObject({ cause });
    }).pipe(database("phone")),
  );
});

it("refreshes waiting views without a checkpoint notification and never waits on local graphs", async () => {
  const { network } = storage();
  const recordId = Model.RecordId.make("take");

  await Effect.runPromise(
    Effect.gen(function* () {
      const wait = FileSync.waitForLocalFile(recordId);

      const local = wait.pipe(
        Effect.provideService(GraphSyncConfiguration.Config, { mode: "local" }),
      );

      expect(yield* Effect.flip(local)).toBeInstanceOf(RecordFiles.MissingFile);

      const waiting = yield* Effect.forkScoped(wait);
      yield* TestClock.adjust("1 second");
      const file = new Blob(["take"]);
      yield* RecordFiles.save({ recordId, file });
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(waiting)).toBe(file);
      expect(yield* local).toBe(file);
      expect(yield* wait).toBe(file);
      expect(network).not.toHaveBeenCalled();
    }).pipe(
      Effect.scoped,
      Effect.provide(TestClock.layer()),
      Effect.provide(services),
      database("phone"),
    ),
  );
});

it("starts the file sync checkpoint at zero and ignores stale advances", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const checkpoint = yield* FileSyncCheckpointRepo.Service;

      expect(yield* checkpoint.get().exec).toBe(0);
      yield* checkpoint.advance(3);
      yield* checkpoint.advance(2);
      expect(yield* checkpoint.get().exec).toBe(3);
    }).pipe(Effect.provide(services), database("phone")),
  );
});

it("resumes in upload order across branches and wakes waiting file views", async () => {
  const { network, remote, disk, transport } = storage();
  const local = Model.RecordId.make("local");
  const draft = Model.RecordId.make("draft");
  const main = Model.RecordId.make("main");
  const later = Model.RecordId.make("later");
  const branchId = OpGraph.mainBranchId;
  const op = { branchId, payload: new Uint8Array([0, 0]), createdAt: DateTime.makeUnsafe(0) };

  await Effect.runPromise(
    Effect.gen(function* () {
      const graph = yield* OpGraph.Service;
      const backups = yield* GraphBackup.Service;
      const checkpoint = yield* FileSyncCheckpointRepo.Service;

      const waitFor = (seq: number) => {
        return checkpoint.get().stream.pipe(
          Stream.filter((current) => current === seq),
          Stream.runHead,
        );
      };

      const backup = backups.exportBackup({
        sourceGraphDisplayName: "phone",
        readFile: RecordFiles.readForBackup,
      });

      for (const recordId of [draft, main, later]) {
        yield* RecordFiles.save({ recordId, file: new Blob([recordId]) }).pipe(database("laptop"));
        yield* FileSync.publish({ config, recordId }).pipe(database("laptop"));
      }

      yield* RecordFiles.save({ recordId: local, file: new Blob([local]) });
      expect(yield* FileSync.hasPendingDownloads()).toBe(false);
      yield* graph.upload({ ...op, recordId: local });
      expect(yield* FileSync.hasPendingDownloads()).toBe(true);
      yield* graph.upload({
        ...op,
        branchId: OplogTables.BranchId.make("unmerged"),
        recordId: draft,
      });
      yield* graph.upload({ ...op, recordId: main });
      network.mockClear();
      expect((yield* backup).files).toEqual([
        { recordId: local, bytes: new TextEncoder().encode(local) },
        { recordId: draft, bytes: FileContent.missing },
        { recordId: main, bytes: FileContent.missing },
      ]);
      expect(network).not.toHaveBeenCalled();

      const waiting = yield* Effect.forkScoped(FileSync.waitForLocalFile(draft));
      const [first, second, third] = remote.keys();
      const failed = Promise.withResolvers<void>();
      network.mockImplementationOnce(() => {
        failed.resolve();

        return new Response(null, { status: 503 });
      });
      const status = yield* SubscriptionRef.make<DownloadStatus>("Idle");

      const states = yield* Effect.forkScoped(
        SubscriptionRef.changes(status).pipe(Stream.changes, Stream.take(5), Stream.runCollect),
      );

      const worker = yield* Effect.forkScoped(FileSync.start(config, status));
      yield* Effect.promise(() => failed.promise);
      yield* waitFor(1);
      expect(yield* FileSync.hasPendingDownloads()).toBe(true);
      expect(network.mock.calls.map(([url]) => url.href)).toEqual([first]);

      // A failed download leaves the log writable and the next file untouched.
      yield* graph.edit({ ...op, recordId: Model.RecordId.make("note") });
      expect(yield* RecordFiles.cached(main)).toEqual(Option.none());
      yield* waitFor(3);
      expect(yield* FileSync.hasPendingDownloads()).toBe(false);
      expect(yield* Fiber.join(states)).toEqual([
        "Idle",
        "Downloading",
        "Retrying",
        "Downloading",
        "Idle",
      ]);
      expect(network.mock.calls.map(([url]) => url.href)).toEqual([first, first, second]);
      const ready = yield* Fiber.join(waiting);
      expect(ready.size).toBe(draft.length);
      yield* Fiber.interrupt(worker);

      network.mockClear();
      expect((yield* backup).files.map((file) => file.recordId)).toEqual([local, draft, main]);
      expect(network).not.toHaveBeenCalled();

      const reads = vi.spyOn(disk, "get");
      const ops = yield* OpRepo.Service;
      const find = vi.spyOn(ops, "find");
      yield* Effect.forkScoped(FileSync.start(config, status));
      yield* Effect.promise(() => vi.waitFor(() => expect(find).toHaveBeenCalled()));
      expect(find.mock.calls[0]?.[0]?.filter?.afterLocalSeq).toBe(3);
      expect(reads).not.toHaveBeenCalled();
      yield* graph.upload({ ...op, recordId: later });
      yield* waitFor(5);
      expect(network).toHaveBeenCalledTimes(1);
      expect(network.mock.calls[0]?.[0].href).toBe(third);
    }).pipe(
      Effect.scoped,
      Effect.provide(services),
      database("phone"),
      transport,
      Effect.timeout("5 seconds"),
    ),
  );
});

function storage() {
  const disk = new Map<string, Blob>();
  const close = vi.fn(async () => {});
  const abort = vi.fn(async () => {});
  vi.stubGlobal("navigator", { storage: { getDirectory: () => directory("") } });
  const remote = new Map<string, Blob>();

  vi.stubGlobal("location", new URL("https://manotes.example/"));

  const network = vi.fn((url: URL, options: RequestInit) => {
    expect(url.href).toMatch(/^https:\/\/manotes\.example\/api\/files\/graph\/[a-f0-9]{64}$/);
    expect(options.redirect).toBe("error");
    expect(options.cache).toBe("no-store");

    if (options.method === "PUT" && options.body instanceof Uint8Array) {
      if (remote.has(url.href)) return new Response(null, { status: 412 });
      remote.set(url.href, new Blob([new Uint8Array(options.body)]));

      return new Response(null, { status: 201 });
    }

    return new Response(remote.get(url.href), { status: remote.has(url.href) ? 200 : 404 });
  });

  const transport = Effect.provideService(FetchHttpClient.Fetch, async (url, options) => {
    if (!(url instanceof URL) || !options) throw new Error("Expected a file request");

    return network(url, options);
  });

  return { disk, remote, network, transport, close, abort };

  function directory(prefix: string) {
    return {
      getDirectoryHandle: (name: string) => directory(prefix + name + "/"),
      getFileHandle: (name: string, opts: FileSystemGetFileOptions) => {
        const key = prefix + name;

        if (!opts.create && !disk.has(key)) throw new DOMException("missing", "NotFoundError");

        return {
          getFile: async () => disk.get(key) ?? new Blob(),
          createWritable: () => ({ write: (blob: Blob) => disk.set(key, blob), close, abort }),
        };
      },
    };
  }
}
