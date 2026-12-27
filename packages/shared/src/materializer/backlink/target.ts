import type * as Model from "@manotes/model";
import type { UnknownNodeJSON } from "../../node-json";
import { BacklinkSpec } from "../../editor/backlink/spec";

export function collectBacklinkTargetIds(node: UnknownNodeJSON): ReadonlyArray<Model.RecordId> {
  const backlinks = new Set<Model.RecordId>();

  visit(node, backlinks);

  return Array.from(backlinks);
}

function visit(node: UnknownNodeJSON, backlinks: Set<Model.RecordId>): void {
  if (node.type === "backlink") backlinks.add(BacklinkSpec.decodeAttrs(node.attrs).id);

  for (const child of node.content ?? []) {
    visit(child, backlinks);
  }
}
