/// <reference lib="webworker" />

const PAGE = 4096;

export const validBranchName = /^[a-zA-Z0-9_]{1,40}$/;

const empty = { size: 0, mapOffset: 0 };

interface Head {
  size: number;
  mapOffset: number;
}

// The VFS holds the directory's Web Lock for the lifetime of these three handles.
export class CowStore {
  readonly heads = new Map<string, Head>();
  private lastHeadsOffset = 0;
  private readonly files = new Map<string, FileSystemFileHandle>();
  private handles?: {
    pages: FileSystemSyncAccessHandle;
    maps: FileSystemSyncAccessHandle;
    heads: FileSystemSyncAccessHandle;
  };
  private poisoned = false;

  constructor(private readonly directory: FileSystemDirectoryHandle) {}

  get pages() {
    return this.handles!.pages;
  }
  private get maps() {
    return this.handles!.maps;
  }
  private get headsFile() {
    return this.handles!.heads;
  }

  async acquire(onDelete: (name: string) => void) {
    const opened: FileSystemSyncAccessHandle[] = [];

    const open = async (name: string) => {
      let file = this.files.get(name);

      if (!file) {
        file = await this.directory.getFileHandle(name, { create: true });
        this.files.set(name, file);
      }

      const handle = await acquireHandle(file);
      opened.push(handle);

      return handle;
    };

    try {
      this.handles = {
        pages: await open("pages"),
        maps: await open("maps"),
        heads: await open("heads"),
      };
      this.refresh(onDelete);
      this.poisoned = false;

      if (!this.lastHeadsOffset) this.create("main");
    } catch (error) {
      for (const handle of opened) handle.close();
      this.handles = undefined;
      throw error;
    }
  }

  release() {
    this.headsFile.close();
    this.maps.close();
    this.pages.close();
    this.handles = undefined;
  }

  create(name: string) {
    this.publish(name, empty);
  }

  fork(source: string, name: string) {
    if (this.heads.has(name)) throw new Error(`Branch already exists: ${name}`);
    this.publish(name, this.head(source));
  }

  head(name: string) {
    const head = this.heads.get(name);

    if (!head) throw new Error(`Unknown branch: ${name}`);

    return head;
  }

  openFile(name: string) {
    const head = this.head(name);

    return new CowFile(this, name, head, head.size, Array.from(this.readMap(head)));
  }

  deleteBranch(name: string, files: Iterable<CowFile> = []) {
    this.publish(name, null);
    let pagesTail = 0;
    let mapsTail = 0;

    for (const head of this.heads.values()) {
      const map = this.readMap(head);

      for (const id of map) pagesTail = Math.max(pagesTail, id * PAGE);

      if (map.length) {
        mapsTail = Math.max(mapsTail, head.mapOffset + Math.ceil((map.length * 4) / PAGE) * PAGE);
      }
    }

    // A dirty pager may have spilled uncommitted pages beyond every published head.
    if (Array.from(files).some((file) => file.dirty)) pagesTail = this.pages.getSize();

    for (const [handle, tail] of [
      [this.pages, pagesTail],
      [this.maps, mapsTail],
    ] as const) {
      if (handle.getSize() > tail) {
        handle.truncate(tail);
        handle.flush();
      }
    }
  }

  private readMap(head: Head) {
    const map = new Uint32Array(Math.ceil(head.size / PAGE));

    if (map.length) readExact(this.maps, map, head.mapOffset);

    return map;
  }

  stats() {
    const logicalPages = new Map<string, number>();
    const reachable = new Set<number>();

    for (const [name, head] of this.heads) {
      const map = this.readMap(head);
      logicalPages.set(name, map.length);

      for (const id of map) if (id) reachable.add(id);
    }

    const physicalPages = Math.ceil(this.pages.getSize() / PAGE);

    return {
      physicalPages,
      unreachablePages: physicalPages - reachable.size,
      logicalPages: Object.fromEntries(logicalPages),
      metadataBytes: this.headsFile.getSize() + this.maps.getSize(),
      dataBytes: this.pages.getSize(),
    };
  }

  commit(name: string, size: number, ids: number[]) {
    // Start a fresh block so a torn append cannot damage the preceding map.
    const mapOffset = Math.ceil(this.maps.getSize() / PAGE) * PAGE;
    const map = Uint32Array.from(ids);
    this.pages.flush();

    if (map.length) writeExact(this.maps, map, mapOffset);
    this.maps.flush();
    const head = { size, mapOffset };
    this.publish(name, head);

    return head;
  }

  // Each aligned record names one immutable map. A torn final append leaves the prior head intact.
  publish(name: string, head: Head | null) {
    if (!validBranchName.test(name)) throw new Error(`Invalid branch name: ${name}`);

    if (this.poisoned) throw new Error("Reopen the store after a head write failure");
    const bytes = new Uint8Array(PAGE);
    const view = new DataView(bytes.buffer);
    view.setFloat64(0, head?.size ?? -1, true);
    view.setFloat64(8, head?.mapOffset ?? 0, true);
    bytes.set(new TextEncoder().encode(name), 16);
    view.setUint32(PAGE - 4, checksum(bytes), true);

    try {
      writeExact(this.headsFile, bytes, this.lastHeadsOffset);
      this.headsFile.flush();
    } catch (error) {
      this.poisoned = true;
      throw error;
    }

    this.lastHeadsOffset += PAGE;

    if (head) this.heads.set(name, head);
    else this.heads.delete(name);
  }

  private refresh(onDelete: (name: string) => void) {
    const length = this.headsFile.getSize();

    if (length === this.lastHeadsOffset) return;

    if (length < this.lastHeadsOffset) throw new Error("Branch history shrank");
    const bytes = new Uint8Array(PAGE);
    const view = new DataView(bytes.buffer);
    let offset = this.lastHeadsOffset;

    while (offset + PAGE <= length) {
      readExact(this.headsFile, bytes, offset);

      if (view.getUint32(PAGE - 4, true) !== checksum(bytes)) {
        if (offset + PAGE !== length) throw new Error("Damaged branch history");
        break;
      }

      const size = view.getFloat64(0, true);
      const mapOffset = view.getFloat64(8, true);
      const name = new TextDecoder().decode(bytes.subarray(16, bytes.indexOf(0, 16)));

      if (size < 0) {
        this.heads.delete(name);
        onDelete(name);
      } else this.heads.set(name, { size, mapOffset });
      offset += PAGE;
    }

    if (offset !== length) {
      this.headsFile.truncate(offset);
      this.headsFile.flush();
    }

    this.lastHeadsOffset = offset;
  }
}

// Each SQLite connection owns a private working map. Zero denotes a sparse page.
export class CowFile {
  dirty = false;
  constructor(
    private readonly store: CowStore,
    readonly name: string,
    public head: Head,
    public size: number,
    private readonly ids: number[],
  ) {}

  read(bytes: Uint8Array, offset: number) {
    const length = Math.max(0, Math.min(bytes.length, this.size - offset));
    bytes.fill(0);
    let done = 0;

    while (done < length) {
      const pos = offset + done;
      const within = pos % PAGE;
      const count = Math.min(length - done, PAGE - within);
      const id = this.ids[Math.floor(pos / PAGE)];

      if (id) {
        readExact(this.store.pages, bytes.subarray(done, done + count), (id - 1) * PAGE + within);
      }

      done += count;
    }

    return length;
  }

  write(bytes: Uint8Array, offset: number) {
    let done = 0;

    while (done < bytes.length) {
      const pos = offset + done;
      const index = Math.floor(pos / PAGE);
      const within = pos % PAGE;
      const count = Math.min(bytes.length - done, PAGE - within);
      let page = bytes.subarray(done, done + count);

      if (count < PAGE) {
        const merged = new Uint8Array(PAGE);
        this.read(merged, index * PAGE);
        merged.set(page, within);
        page = merged;
      }

      const physical = Math.ceil(this.store.pages.getSize() / PAGE);

      if (physical >= 0xffffffff) throw new Error("Physical page limit reached");
      writeExact(this.store.pages, page, physical * PAGE);
      this.ids[index] = physical + 1;
      this.size = Math.max(this.size, pos + count);
      this.dirty = true;
      done += count;
    }
  }

  truncate(size: number) {
    if (size === this.size) return;

    if (size < this.size && size % PAGE) {
      // Clear the retained page tail before a later extension can expose it.
      this.write(new Uint8Array(PAGE - (size % PAGE)), size);
    }

    this.ids.length = Math.ceil(size / PAGE);
    this.size = size;
    this.dirty = true;
  }

  commit() {
    if (!this.dirty) return;
    this.head = this.store.commit(this.name, this.size, this.ids);
    this.dirty = false;
  }
}

function readExact(handle: FileSystemSyncAccessHandle, bytes: ArrayBufferView, at: number) {
  if (handle.read(bytes, { at }) !== bytes.byteLength) throw new Error("Short OPFS read");
}

function writeExact(handle: FileSystemSyncAccessHandle, bytes: ArrayBufferView, at: number) {
  if (handle.write(bytes, { at }) !== bytes.byteLength) throw new Error("Short OPFS write");
}

function checksum(bytes: Uint8Array) {
  let crc = -1;

  for (const byte of bytes.subarray(0, PAGE - 4)) {
    crc ^= byte;

    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }

  return (crc ^ -1) >>> 0;
}

// Chromium can release a dead worker's Web Locks before releasing its OPFS
// handles. Keep our storage lock while waiting for that browser cleanup.
async function acquireHandle(file: FileSystemFileHandle) {
  const until = performance.now() + 5000;
  let delay = 4;

  for (;;) {
    try {
      return await file.createSyncAccessHandle();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NoModificationAllowedError")) {
        throw error;
      }

      if (performance.now() >= until) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(100, delay * 2);
    }
  }
}
