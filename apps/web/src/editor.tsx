import type * as Model from "@manotes/model";
import type { JSX } from "@solidjs/web";
import "./editor.css";

import { createEditor, Priority, union, withPriority } from "prosekit/core";
import { ProseKit } from "@manotes/prosekit-solid";
import { createEffect, Errored, Loading, onCleanup, Show } from "solid-js";
import * as Y from "yjs";
import {
  defineYjsCommands,
  defineYjsKeymap,
  defineYjsSyncPlugin,
  defineYjsUndoPlugin,
  type YjsSyncPluginOptions,
  type YjsUndoPluginOptions,
} from "prosekit/extensions/yjs";
import { defineAppExtension } from "./editor.extension";
import { LiveDocAtom } from "./lib/live-doc.atom";
import { defineReadonly } from "prosekit/extensions/readonly";
import { FileRecord } from "./components/record/file-record";
import { PropertyDef } from "./components/record/property-def";
import { RuleDef } from "./components/record/rule-def";
import { PresetDef } from "./components/record/preset-def";
import { ClientDef } from "./components/record/client-def";
import { RecordBacklinks } from "./components/record/record-backlinks";
import { RecordPropGroups } from "./components/record/record-prop-groups";
import { getProsemirrorXmlFragment } from "@manotes/shared/prosemirror/yjs";
import BacklinkMenu, { StreamRefMenu, TabMenu } from "./lib/editor/backlink/menu";
import { Focus } from "./components/record/focus";
import { EditorFocus } from "./lib/editor/focus.extension";
import { EditorAttrs } from "./lib/editor/attrs";
import { createLinkEdit, LinkMenu } from "./lib/editor/link/menu";
import { MobileToolbar } from "./lib/editor/mobile-toolbar";
import { SlashMenu } from "./lib/editor/slash-menu";
import { TableControls } from "./lib/editor/table/controls";
import { EditorSearchHighlight } from "./lib/editor/search-highlight.extension";

type Props = {
  recordId: Model.RecordId;
  attached?: boolean;
  search?: string;
  backlinksTo?: Model.RecordId;
  style?: JSX.CSSProperties;
};

export default function Editor(props: Props): JSX.Element {
  const doc = LiveDocAtom.useDoc({ recordId: () => props.recordId });

  return (
    <Show when={doc()} keyed>
      {(doc) => <ReadyEditor {...props} doc={doc} />}
    </Show>
  );
}

function ReadyEditor(props: Props & { readonly doc: Y.Doc }) {
  const focus = Focus.use();

  const editor = createEditor({
    extension: union([
      defineYjs({ doc: props.doc }),
      defineAppExtension(),
      EditorFocus.define(() => focus.requestParent()),
      EditorSearchHighlight.define(),
    ]),
  });

  onCleanup(() => editor.unmount());

  const attrs = EditorAttrs.use({ doc: () => props.doc });

  createEffect(attrs.editable, {
    effect: (editable) => {
      if (!editable) return editor.use(defineReadonly());
    },
    error: () => editor.use(defineReadonly()),
  });

  createEffect(
    () => ({ search: props.search ?? "", backlinksTo: props.backlinksTo }),
    ({ search, backlinksTo }) => {
      EditorSearchHighlight.set(editor.view, search, backlinksTo);
    },
  );

  const fid = Focus.useId();

  const fnode = Focus.createNode(() => ({
    id: fid.editor(props.recordId),
    enabled: props.attached ?? true,
    focus: (_element, options) => {
      // The pooled view keeps a live, transaction-mapped selection; reuse it
      // only while visible, so entering a long record does not jump.
      const view = editor.view;
      EditorFocus.placeCaretInView(view);
      view.focus();

      if (options?.reveal) view.dispatch(view.state.tr.scrollIntoView());
    },
  }));

  const linkEdit = createLinkEdit();

  return (
    <ProseKit editor={editor}>
      {/* ProseKit appends node view portals after its children, and Solid
          re-inserts trailing siblings when they mount. Re-inserting the
          autocomplete elements reconfigures the editor mid-transaction,
          which reverts it from Yjs, so keep a single stable child. */}
      <div class="contents">
        <div
          ref={(element) => {
            editor.mount(element);
            fnode.setElement(element);
          }}
          class="outline-none p-4"
          style={props.style}
        />
        <div class="grid grid-cols-1 gap-2 px-4 pb-4 empty:hidden">
          <Errored fallback={null}>
            <Show when={(props.attached ?? true) && attrs.file()}>
              {(file) => <FileRecord.Root recordId={props.recordId} extension={file().extension} />}
            </Show>
            <Show when={attrs.definition()}>
              {(definition) => (
                <PropertyDef.Root recordId={props.recordId} doc={props.doc} attrs={definition()} />
              )}
            </Show>
            <Show when={attrs.rule()}>
              {(rule) => <RuleDef.Root recordId={props.recordId} doc={props.doc} attrs={rule()} />}
            </Show>
            <Show when={attrs.preset()}>
              {(preset) => (
                <PresetDef.Root recordId={props.recordId} doc={props.doc} attrs={preset()} />
              )}
            </Show>
            <Show when={attrs.client()}>
              {(client) => <ClientDef.Root recordId={props.recordId} attrs={client()} />}
            </Show>
          </Errored>
          <RecordPropGroups.Root recordId={props.recordId} doc={props.doc} />
          <Show when={props.attached ?? true}>
            <Errored fallback={null}>
              <Loading fallback={null}>
                <RecordBacklinks.Root recordId={props.recordId} />
              </Loading>
            </Errored>
          </Show>
        </div>
        <BacklinkMenu currentRecordId={props.recordId} />
        <TabMenu />
        <StreamRefMenu />
        <SlashMenu />
        <TableControls />
        <LinkMenu edit={linkEdit} />
        {/* Leaving to the record, like Escape, drops the keyboard; a plain blur gets refocused. */}
        <MobileToolbar linkEdit={linkEdit} onDismiss={() => focus.requestParent()} />
      </div>
    </ProseKit>
  );
}

export interface YjsOptions {
  doc: Y.Doc;
  fragment?: Y.XmlFragment;
  sync?: YjsSyncPluginOptions;
  undo?: YjsUndoPluginOptions;
}

/**
 * @public
 */
export function defineYjs(options: YjsOptions) {
  const { doc, sync, undo } = options;
  const fragment = options.fragment ?? getProsemirrorXmlFragment(doc);

  return withPriority(
    union([
      defineYjsKeymap(),
      defineYjsCommands(),
      defineYjsUndoPlugin({ ...undo }),
      defineYjsSyncPlugin({ ...sync, fragment }),
    ]),
    Priority.high,
  );
}
