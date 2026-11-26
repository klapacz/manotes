export type Fault = {
  at: number;
  kind: "crash" | "short" | "quota";
  bytes: number;
};

export class PowerCut extends Error {}

class Bytes {
  data = new Uint8Array(0);
  size = 0;

  resize(size: number) {
    if (size > this.data.length) {
      const grown = new Uint8Array(Math.max(size, 4096, this.data.length * 2));
      grown.set(this.data.subarray(0, this.size));
      this.data = grown;
    }

    if (size > this.size) this.data.fill(0, this.size, size);
    this.size = size;
  }

  write(data: Uint8Array, at: number) {
    if (!data.length) return;
    this.resize(Math.max(this.size, at + data.length));
    this.data.set(data, at);
  }
}

class DiskFile {
  readonly buffered = new Bytes();
  readonly durable = new Bytes();
  handle?: symbol;
  busy = 0;
  attempts = 0;
  private dirtyFrom = Infinity;

  write(data: Uint8Array, at: number) {
    if (data.length) this.dirtyFrom = Math.min(this.dirtyFrom, at);
    this.buffered.write(data, at);
  }

  truncate(size: number) {
    this.dirtyFrom = Math.min(this.dirtyFrom, this.buffered.size, size);
    this.buffered.resize(size);
  }

  persist(bytes: number) {
    const start = this.dirtyFrom;

    if (bytes === Infinity) this.durable.resize(this.buffered.size);
    this.durable.write(
      this.buffered.data.subarray(start, Math.min(start + bytes, this.buffered.size)),
      start,
    );

    if (bytes === Infinity) this.dirtyFrom = Infinity;
  }

  powerCut() {
    this.buffered.resize(this.durable.size);
    this.buffered.data.set(this.durable.data.subarray(0, this.durable.size));
    this.dirtyFrom = Infinity;
    this.handle = undefined;
  }
}

export class FakeOpfs {
  readonly operations: string[] = [];
  fault?: Fault;
  private readonly files = new Map<string, DiskFile>();

  // SAFETY: CowStore uses only getFileHandle and createSyncAccessHandle from these handles.
  readonly directory = {
    getFileHandle: async (name: string) => ({
      createSyncAccessHandle: async () => this.open(name),
    }),
  } as FileSystemDirectoryHandle;

  size(name: string) {
    return this.file(name).buffered.size;
  }

  durableSize(name: string) {
    return this.file(name).durable.size;
  }

  block(name: string, attempts: number) {
    this.file(name).busy = attempts;
  }

  attempts(name: string) {
    return this.file(name).attempts;
  }

  powerCut() {
    for (const file of this.files.values()) file.powerCut();
  }

  private file(name: string) {
    let file = this.files.get(name);

    if (!file) {
      file = new DiskFile();
      this.files.set(name, file);
    }

    return file;
  }

  private boundary(name: string, operation: "write" | "truncate" | "flush") {
    const at = this.operations.push(name + "." + operation) - 1;

    if (this.fault?.at !== at) return;
    const fault = this.fault;
    this.fault = undefined;

    if (fault.kind === "quota") throw new DOMException(name, "QuotaExceededError");

    return fault;
  }

  private cut(file: DiskFile, bytes: number): never {
    file.persist(bytes);
    this.powerCut();
    throw new PowerCut("Power cut at " + this.operations.at(-1));
  }

  private open(name: string): FileSystemSyncAccessHandle {
    const file = this.file(name);
    file.attempts++;

    if (file.handle || file.busy > 0) {
      if (file.busy > 0) file.busy--;
      throw new DOMException(name, "NoModificationAllowedError");
    }

    const token = Symbol(name);
    file.handle = token;

    function checkOpen() {
      if (file.handle !== token) throw new Error("I/O without an open " + name + " handle");
    }

    return {
      read: (buffer, { at = 0 } = {}) => {
        checkOpen();
        const output = byteView(buffer);

        const bytes = file.buffered.data.subarray(
          Math.min(at, file.buffered.size),
          Math.min(at + output.length, file.buffered.size),
        );

        output.set(bytes);

        return bytes.length;
      },
      write: (buffer, { at = 0 } = {}) => {
        checkOpen();
        const fault = this.boundary(name, "write");
        const input = byteView(buffer);
        const count = Math.min(fault?.bytes ?? input.length, input.length);
        file.write(input.subarray(0, count), at);

        if (fault?.kind === "crash") this.cut(file, Infinity);

        return count;
      },
      truncate: (size) => {
        checkOpen();
        const fault = this.boundary(name, "truncate");
        file.truncate(size);

        if (fault?.kind === "crash") this.cut(file, fault.bytes);
      },
      flush: () => {
        checkOpen();
        const fault = this.boundary(name, "flush");

        if (fault?.kind === "crash") this.cut(file, fault.bytes);

        if (fault?.kind === "short") throw new Error("Short OPFS flush");
        file.persist(Infinity);
      },
      getSize: () => {
        checkOpen();

        return file.buffered.size;
      },
      close: () => {
        if (file.handle === token) file.handle = undefined;
      },
    };
  }
}

function byteView(buffer: AllowSharedBufferSource) {
  if (ArrayBuffer.isView(buffer)) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }

  return new Uint8Array(buffer);
}
