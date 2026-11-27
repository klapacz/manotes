import type { JSX } from "@solidjs/web";
import { defineAppSchema } from "@manotes/shared/editor.schema";
import { BacklinkSpec } from "@manotes/shared/editor/backlink/spec";
import type { InlineDeletion, InlineInsertion } from "@manotes/shared/record/diff";
import { ProseKit } from "@manotes/prosekit-solid";
import { createEditor, definePlugin, jsonFromNode, union } from "prosekit/core";
import { defineReadonly } from "prosekit/extensions/readonly";
import { DOMSerializer, type Fragment, type ProseMirrorNode } from "prosekit/pm/model";
import { Plugin, PluginKey } from "prosekit/pm/state";
import { Decoration, DecorationSet } from "prosekit/pm/view";
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { defineBacklinkRuntime } from "../../lib/editor/backlink/extension";
import { defineStreamRefRuntime } from "../../lib/editor/stream-ref/extension";

export type InlineDiffSpec = {
  readonly insertions: readonly InlineInsertion[];
  readonly deletions: readonly InlineDeletion[];
  readonly backlinkLabels: Readonly<Record<string, string>>;
};

export function ReadOnlyDocView(props: {
  doc: ProseMirrorNode;
  inlineDiff?: InlineDiffSpec;
  class?: string;
}): JSX.Element {
  const doc = createMemo(() => props.doc, { equals: (a, b) => a.eq(b) });

  const editor = createEditor({
    extension: union(
      defineAppSchema({ readonly: true }),
      defineReadonly(),
      defineBacklinkRuntime(),
      defineStreamRefRuntime(),
      definePlugin(createDiffDecorationsPlugin()),
    ),
  });

  const [mounted, setMounted] = createSignal(false);

  onCleanup(() => editor.unmount());

  createEffect(
    () => (mounted() ? doc() : undefined),
    (nextDoc) => {
      if (!nextDoc || !editor.mounted) return;

      // Pass JSON (not ProseMirrorNode) because ProseKit asserts schema identity.
      editor.setContent(jsonFromNode(nextDoc));
    },
  );

  createEffect(
    () => (mounted() ? { doc: doc(), inlineDiff: props.inlineDiff } : undefined),
    (next) => {
      if (!next || !editor.mounted) return;

      const view = editor.view;

      view.dispatch(
        view.state.tr
          .setMeta(diffDecorationsKey, next.inlineDiff ?? null)
          .setMeta("addToHistory", false),
      );
    },
  );

  return (
    <div class={props.class}>
      <ProseKit editor={editor}>
        <div class="contents">
          <div
            ref={(element) => {
              editor.mount(element);
              setMounted(true);
            }}
            class="outline-none"
          />
        </div>
      </ProseKit>
    </div>
  );
}

const diffDecorationsKey = new PluginKey<DecorationSet>("manotes-record-diff");

function createDiffDecorationsPlugin() {
  return new Plugin<DecorationSet>({
    key: diffDecorationsKey,
    state: {
      init: () => DecorationSet.empty,
      apply: (tr, prev) => {
        // SAFETY: only this plugin's meta key writes InlineDiffSpec | null values.
        const nextSpec = tr.getMeta(diffDecorationsKey) as InlineDiffSpec | null | undefined;

        if (nextSpec === undefined) return prev;

        if (nextSpec === null) return DecorationSet.empty;

        return buildDecorationSet(tr.doc, nextSpec);
      },
    },
    props: {
      decorations: (state) => diffDecorationsKey.getState(state) ?? DecorationSet.empty,
    },
  });
}

function buildDecorationSet(doc: ProseMirrorNode, spec: InlineDiffSpec): DecorationSet {
  const decorations: Decoration[] = [];
  const serializer = createDeletedSerializer(doc.type.schema, spec.backlinkLabels);

  for (const ins of spec.insertions) {
    if (ins.from < 0 || ins.to > doc.content.size || ins.from >= ins.to) continue;

    if (ins.kind === "text") {
      decorations.push(Decoration.inline(ins.from, ins.to, { class: "record-diff-ins" }));
    } else {
      decorations.push(Decoration.node(ins.from, ins.to, { class: "record-diff-ins-node" }));
    }
  }

  for (const del of spec.deletions) {
    if (del.pos < 0 || del.pos > doc.content.size) continue;

    decorations.push(
      Decoration.widget(del.pos, () => renderDeletedFragmentDOM(serializer, del.content), {
        side: -1,
        ignoreSelection: true,
      }),
    );
  }

  return DecorationSet.create(doc, decorations);
}

function createDeletedSerializer(
  schema: ProseMirrorNode["type"]["schema"],
  backlinkLabels: Readonly<Record<string, string>>,
): DOMSerializer {
  return new DOMSerializer(
    {
      ...DOMSerializer.nodesFromSchema(schema),
      backlink: (node) => {
        const { id } = BacklinkSpec.decodeAttrs(node.attrs);

        return [
          "span",
          {
            class: "record-diff-del-backlink",
            "data-backlink": "",
            "data-backlink-id": id,
          },
          backlinkLabels[id] ?? id,
        ];
      },
    },
    DOMSerializer.marksFromSchema(schema),
  );
}

function renderDeletedFragmentDOM(serializer: DOMSerializer, content: Fragment): HTMLElement {
  const del = document.createElement("del");
  del.className = "record-diff-del";
  del.setAttribute("data-record-diff-deleted", "");

  serializer.serializeFragment(content, { document }, del);

  return del;
}
