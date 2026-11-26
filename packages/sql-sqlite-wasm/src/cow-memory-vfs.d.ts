// wa-sqlite 1.0.9's bundled MemoryVFS declaration predates the j* facade in
// src/examples/MemoryVFS.js. Describe the methods used for temporary files here.
declare module "wa-sqlite/src/examples/MemoryVFS" {
  export interface MemoryFiles extends SQLiteVFS {
    close(): void;
    name: string;
    readonly mapIdToFile: { has(id: number): boolean };
    jOpen(name: string | null, id: number, flags: number, out: DataView): number;
    jClose(id: number): number;
    jRead(id: number, data: Uint8Array, offset: number): number;
    jWrite(id: number, data: Uint8Array, offset: number): number;
    jTruncate(id: number, size: number): number;
    jFileSize(id: number, out: DataView): number;
    jDelete(name: string, syncDir: number): number;
    jAccess(name: string, flags: number, out: DataView): number;
  }
  export const MemoryVFS: new (
    name: string,
    module: { UTF8ToString(pointer: number): string },
  ) => MemoryFiles;
}
