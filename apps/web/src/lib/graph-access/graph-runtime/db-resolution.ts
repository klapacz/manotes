export const getPath = (localGraphId: string) => `${localGraphId}.sqlite3`;

export const getOplogPath = (localGraphId: string) => `${localGraphId}.oplog.sqlite3`;

export * as GraphRuntimeDBResolution from "./db-resolution";
