/**
 * Adapted from wa-sqlite/src/examples/OPFSCoopSyncVFS.js, copyright 2024 Roy T.
 * Hashimoto, at 779219540f66cecaa159da32b3b8936697ba10a7. Its private lease
 * methods cannot be reused for a shared COW store. Keep its synchronous
 * jOpen/jLock BUSY + retryOps and BroadcastChannel handoff. Lease pages, maps
 * and heads together, count locks across branches, and use MemoryVFS for journals.
 */
import * as SQLite from "wa-sqlite";
import { MemoryVFS } from "wa-sqlite/src/examples/MemoryVFS";
import { CowStore, validBranchName, type CowFile } from "./cow-store.ts";

interface WasmModule {
  UTF8ToString(pointer: number): string;
  retryOps: Promise<void>[];
}

interface Connection {
  file: CowFile;
  level: number;
  deleted: boolean;
}

export class CowOpfsVFS extends MemoryVFS {
  private readonly connections = new Map<number, Connection>();
  private readonly byName = new Map<string, Connection>();
  private readonly channel: BroadcastChannel;
  private activeLocks = 0;
  private isHandleRequested = false;
  private pending?: Promise<void>;
  private releaseLock?: () => void;
  private failed = false;
  private closed = false;

  private constructor(
    private readonly wasm: WasmModule,
    private readonly store: CowStore,
    key: string,
  ) {
    super("cow-opfs", wasm);
    this.channel = new BroadcastChannel(key);
    this.channel.onmessage = () => {
      if (!this.releaseLock && !this.pending) return;
      this.isHandleRequested = true;
      this.yieldIfRequested();
    };
  }

  static async create(module: WasmModule, directory: FileSystemDirectoryHandle) {
    const root = await navigator.storage.getDirectory();
    const path = await root.resolve(directory);

    if (!path) throw new Error("Expected an OPFS directory");

    return new CowOpfsVFS(module, new CowStore(directory), "manotes-cow:" + JSON.stringify(path));
  }

  fork(source: string, name: string) {
    return this.withLease(() => this.store.fork(source, name));
  }

  listBranches() {
    return this.withLease(() => Array.from(this.store.heads.keys()).sort());
  }

  deleteBranch(name: string) {
    return this.withLease(() => {
      if (this.byName.has(name)) throw new Error(`Branch is open: ${name}`);
      this.store.head(name);
      this.store.deleteBranch(
        name,
        Array.from(this.byName.values(), ({ file }) => file),
      );
    });
  }

  stats() {
    return this.withLease(() => this.store.stats());
  }

  close() {
    if (this.connections.size || this.pending) {
      throw new Error("Close SQLite connections before closing the VFS");
    }

    this.closed = true;
    super.close();
    this.release();
    this.channel.close();
  }

  jOpen(name: string | null, id: number, flags: number, out: DataView) {
    if (flags & (SQLite.SQLITE_OPEN_WAL | SQLite.SQLITE_OPEN_SUPER_JOURNAL)) {
      return SQLite.SQLITE_CANTOPEN;
    }

    if (!(flags & SQLite.SQLITE_OPEN_MAIN_DB)) return super.jOpen(name, id, flags, out);

    if (!name || !validBranchName.test(name)) return SQLite.SQLITE_CANTOPEN;

    if (this.byName.has(name)) return SQLite.SQLITE_BUSY;

    if (!this.ready()) return SQLite.SQLITE_BUSY;
    const exists = this.store.heads.has(name);

    if (!exists && !(flags & SQLite.SQLITE_OPEN_CREATE)) return SQLite.SQLITE_CANTOPEN;

    if (exists && flags & SQLite.SQLITE_OPEN_EXCLUSIVE) return SQLite.SQLITE_CANTOPEN;

    return this.io(() => {
      if (!exists) this.store.create(name);

      const connection: Connection = {
        file: this.store.openFile(name),
        level: SQLite.SQLITE_LOCK_NONE,
        deleted: false,
      };

      this.connections.set(id, connection);
      this.byName.set(name, connection);
      out.setInt32(0, flags, true);

      return SQLite.SQLITE_OK;
    });
  }

  jClose(id: number) {
    const connection = this.connections.get(id);

    // SQLite closes the incomplete file after jOpen returns BUSY for acquisition.
    if (!connection) return this.mapIdToFile.has(id) ? super.jClose(id) : SQLite.SQLITE_OK;
    this.jUnlock(id, SQLite.SQLITE_LOCK_NONE);
    this.connections.delete(id);
    this.byName.delete(connection.file.name);

    return SQLite.SQLITE_OK;
  }

  jRead(id: number, bytes: Uint8Array, at: number) {
    const file = this.connections.get(id)?.file;

    if (!file) return super.jRead(id, bytes, at);

    return this.io(() => {
      // open_v2 reads the header before SQLite takes its first SHARED lock.
      const count = file.read(bytes.subarray(), at);
      this.yieldIfRequested();

      return count === bytes.length ? SQLite.SQLITE_OK : SQLite.SQLITE_IOERR_SHORT_READ;
    });
  }

  jWrite(id: number, bytes: Uint8Array, at: number) {
    const file = this.connections.get(id)?.file;

    if (!file) return super.jWrite(id, bytes, at);

    return this.io(() => {
      file.write(bytes.subarray(), at);

      return SQLite.SQLITE_OK;
    });
  }

  jTruncate(id: number, size: number) {
    const file = this.connections.get(id)?.file;

    if (!file) return super.jTruncate(id, size);

    return this.io(() => {
      file.truncate(size);

      return SQLite.SQLITE_OK;
    });
  }

  jFileSize(id: number, out: DataView) {
    const file = this.connections.get(id)?.file;

    if (!file) return super.jFileSize(id, out);
    out.setBigInt64(0, BigInt(file.size), true);

    return SQLite.SQLITE_OK;
  }

  jLock(id: number, level: number) {
    const connection = this.connections.get(id);

    if (!connection) return SQLite.SQLITE_OK;

    if (!this.ready()) return SQLite.SQLITE_BUSY;

    // A peer may delete and recreate this name while the connection is idle.
    if (connection.deleted) return SQLite.SQLITE_IOERR;

    if (connection.level === SQLite.SQLITE_LOCK_NONE && level > connection.level) {
      this.activeLocks++;
    }

    connection.level = level;

    return SQLite.SQLITE_OK;
  }

  jUnlock(id: number, level: number) {
    const connection = this.connections.get(id);

    if (connection && connection.level !== SQLite.SQLITE_LOCK_NONE) {
      if (level === SQLite.SQLITE_LOCK_NONE) this.activeLocks--;
      connection.level = level;
      this.yieldIfRequested();
    }

    return SQLite.SQLITE_OK;
  }

  jCheckReservedLock(id: number, out: DataView) {
    const level = this.connections.get(id)?.level ?? SQLite.SQLITE_LOCK_NONE;
    out.setInt32(0, Number(level >= SQLite.SQLITE_LOCK_RESERVED), true);

    return SQLite.SQLITE_OK;
  }

  jSync(id: number) {
    if (!this.connections.get(id)?.file.dirty) return SQLite.SQLITE_OK;

    return this.io(() => {
      this.store.pages.flush();

      return SQLite.SQLITE_OK;
    });
  }

  jAccess(name: string, flags: number, out: DataView) {
    if (!validBranchName.test(name)) return super.jAccess(name, flags, out);

    if (!this.ready()) return SQLite.SQLITE_BUSY;
    out.setInt32(0, Number(this.store.heads.has(name)), true);

    return SQLite.SQLITE_OK;
  }

  jDelete(name: string, syncDir: number) {
    if (this.byName.has(name)) return SQLite.SQLITE_BUSY;

    if (validBranchName.test(name) && !this.ready()) return SQLite.SQLITE_BUSY;

    return this.io(() => {
      if (this.store.heads.has(name)) {
        this.store.deleteBranch(
          name,
          Array.from(this.byName.values(), ({ file }) => file),
        );

        return SQLite.SQLITE_OK;
      }

      if (name.endsWith("-journal")) this.byName.get(name.slice(0, -8))?.file.commit();

      return super.jDelete(name, syncDir);
    });
  }

  jFileControl(id: number, op: number, arg: DataView) {
    if (op === SQLite.SQLITE_FCNTL_COMMIT_PHASETWO) {
      return this.io(() => {
        // VACUUM can truncate the database after SQLite deletes its rollback journal.
        this.connections.get(id)?.file.commit();

        return SQLite.SQLITE_OK;
      });
    }

    if (op !== SQLite.SQLITE_FCNTL_PRAGMA) return SQLite.SQLITE_NOTFOUND;
    const pointer = arg.getUint32(8, true);

    if (!pointer) return SQLite.SQLITE_NOTFOUND;
    const key = this.wasm.UTF8ToString(arg.getUint32(4, true)).toLowerCase();
    const value = this.wasm.UTF8ToString(pointer).toLowerCase();

    if (key === "journal_mode" && value !== "delete") return SQLite.SQLITE_ERROR;

    if (key === "locking_mode" && value !== "normal") return SQLite.SQLITE_ERROR;

    if (key === "page_size" && Number(value) !== 4096) return SQLite.SQLITE_ERROR;

    return SQLite.SQLITE_NOTFOUND;
  }

  private ready() {
    if (this.releaseLock) return true;
    this.wasm.retryOps.push(this.requestAccessHandle());

    return false;
  }

  private async withLease<T>(run: () => T) {
    while (!this.releaseLock) await this.requestAccessHandle();

    try {
      return run();
    } finally {
      this.yieldIfRequested();
    }
  }

  private requestAccessHandle() {
    if (this.closed) return Promise.reject(new Error("COW VFS is closed"));

    if (this.pending) return this.pending;

    const ready = Promise.withResolvers<void>();
    const notify = () => this.channel.postMessage(null);
    const interval = setInterval(notify, 1000);
    this.pending = ready.promise.finally(() => {
      clearInterval(interval);
      this.pending = undefined;
    });
    void navigator.locks
      .request(this.channel.name, async () => {
        clearInterval(interval);
        await this.store.acquire((name) => {
          const connection = this.byName.get(name);

          if (connection) connection.deleted = true;
        });

        try {
          for (const connection of this.connections.values()) {
            const { file } = connection;

            if (!connection.deleted && file.head !== this.store.head(file.name)) {
              connection.file = this.store.openFile(file.name);
            }
          }
        } catch (error) {
          this.store.release();
          throw error;
        }

        const held = Promise.withResolvers<void>();
        this.releaseLock = held.resolve;
        ready.resolve();
        await held.promise;
      })
      .catch(ready.reject);
    notify();

    return this.pending;
  }

  private yieldIfRequested() {
    if (this.activeLocks === 0 && this.isHandleRequested) this.release();
  }

  private release() {
    if (!this.releaseLock) return;
    this.store.release();
    this.releaseLock();
    this.releaseLock = undefined;
    this.isHandleRequested = false;
  }

  private io(action: () => number) {
    if (this.failed) return SQLite.SQLITE_IOERR;

    try {
      return action();
    } catch (error) {
      // Never publish partially written working state during SQLite's error cleanup.
      this.failed = true;
      console.error(error);

      return SQLite.SQLITE_IOERR;
    }
  }
}
