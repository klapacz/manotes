import { McpToken } from "@manotes/api/mcp/token";
import type * as Model from "@manotes/model";
import { Effect } from "effect";
import { Base64 } from "effect/encoding";
import { createMemo, Show } from "solid-js";
import { GraphRt } from "../../lib";
import { useAtom } from "../../lib/atom-solid";
import { ScriptSkill } from "../../lib/script/skill";
import { Button } from "../ui/button";
import { DescriptionList } from "../ui/description-list";
import { toast } from "../ui/sonner";
import { Surface } from "../ui/surface";
import { ClientAccess } from "./client-access";
import { Focus } from "./focus";

export type Snapshot = {
  readonly client_access: Model.TargetFilter | undefined;
  readonly client_key: Uint8Array | undefined;
};

export function Root(props: { recordId: Model.RecordId; attrs: Snapshot }) {
  const focus = Focus.useNode();
  const graph = GraphRt.use();
  const [skillDownload, downloadSkill] = useAtom(DownloadSkill);
  const [pluginDownload, downloadPlugin] = useAtom(DownloadPlugin);

  const encodedKey = createMemo(() => {
    const key = props.attrs.client_key;

    return key ? Base64.encode(key) : undefined;
  });

  const relayToken = createMemo(() => {
    const record = graph().record;

    if (record.mode !== "cloud") return undefined;

    return McpToken.encodeSync({
      version: 0,
      accountId: record.accountId,
      graphId: record.graphId,
    });
  });

  const mcpUrl = createMemo(() => {
    const token = relayToken();

    return token ? `${window.location.origin}/mcp/${token}` : undefined;
  });

  const relayUrl = createMemo(() => {
    const token = relayToken();

    return token ? `${window.location.origin}/relay/${token}` : undefined;
  });

  return (
    <div class="px-4 pb-4">
      <Surface.Root highlighted={focus.highlightWithin()}>
        <Surface.Header>AGENT</Surface.Header>
        <DescriptionList.Root>
          <DescriptionList.Row>
            <DescriptionList.Term>Access</DescriptionList.Term>
            <DescriptionList.Details>
              <ClientAccess.Link clientId={props.recordId} access={props.attrs.client_access} />
            </DescriptionList.Details>
          </DescriptionList.Row>
          <DescriptionList.Row>
            <DescriptionList.Term>Key</DescriptionList.Term>
            <DescriptionList.Details>
              <Show
                when={encodedKey()}
                fallback={<span class="block py-1 text-fg-subtle">Missing key</span>}
              >
                {(key) => (
                  <div class="flex items-center gap-2">
                    <span class="truncate font-mono text-xs text-fg-subtle">{maskKey(key())}</span>
                    <Button variant="ghost" size="xs" onClick={() => copyText(key(), "Key copied")}>
                      Copy
                    </Button>
                  </div>
                )}
              </Show>
            </DescriptionList.Details>
          </DescriptionList.Row>
          <DescriptionList.Row>
            <DescriptionList.Term>MCP URL</DescriptionList.Term>
            <DescriptionList.Details>
              <Show
                when={mcpUrl()}
                fallback={<span class="block py-1 text-fg-subtle">Sync graph to enable MCP</span>}
              >
                {(url) => (
                  <div class="flex items-center gap-2">
                    <span class="truncate font-mono text-xs text-fg-subtle">{url()}</span>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => copyText(url(), "MCP URL copied")}
                    >
                      Copy
                    </Button>
                  </div>
                )}
              </Show>
            </DescriptionList.Details>
          </DescriptionList.Row>
          <Show when={encodedKey()}>
            {(key) => (
              <DescriptionList.Row>
                <DescriptionList.Term>Install</DescriptionList.Term>
                <DescriptionList.Details>
                  <div class="flex flex-wrap items-center gap-2">
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={skillDownload().waiting}
                      onClick={() => downloadSkill(key())}
                    >
                      Download skill (claude.ai)
                    </Button>
                    <Show when={mcpUrl()}>
                      {(url) => (
                        <Button
                          variant="outline"
                          size="xs"
                          disabled={pluginDownload().waiting}
                          onClick={() => downloadPlugin({ encodedKey: key(), mcpUrl: url() })}
                        >
                          Download plugin (Claude Code, Codex, Gemini CLI, Cursor)
                        </Button>
                      )}
                    </Show>
                    <Show when={relayUrl()}>
                      {(url) => (
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() => {
                            const alias =
                              graph()
                                .record.displayName.trim()
                                .toLowerCase()
                                .replace(/[^a-z0-9]+/g, "-")
                                .replace(/^-|-$/g, "") || "graph";

                            copyText(
                              [
                                " manotes add",
                                shellQuote(alias),
                                `--url ${shellQuote(url())}`,
                                `--key ${shellQuote(key())}`,
                              ].join(" "),
                              "CLI command copied",
                            );
                          }}
                        >
                          Copy CLI setup
                        </Button>
                      )}
                    </Show>
                  </div>
                </DescriptionList.Details>
              </DescriptionList.Row>
            )}
          </Show>
        </DescriptionList.Root>
      </Surface.Root>
    </div>
  );
}

const DownloadSkill = GraphRt.bind((rt) => {
  return rt.fn(
    Effect.fn("ComponentsRecordClientDef.downloadSkill")(function* (encodedKey: string) {
      yield* ScriptSkill.downloadSkillZip(encodedKey).pipe(
        Effect.tapError(() => Effect.sync(() => toast.error("Unable to build skill zip"))),
      );
    }),
  );
});

const DownloadPlugin = GraphRt.bind((rt) => {
  return rt.fn(
    Effect.fn("ComponentsRecordClientDef.downloadPlugin")(function* (opts: {
      readonly encodedKey: string;
      readonly mcpUrl: string;
    }) {
      yield* ScriptSkill.downloadPluginZip(opts).pipe(
        Effect.tapError(() => Effect.sync(() => toast.error("Unable to build plugin zip"))),
      );
    }),
  );
});

function maskKey(key: string): string {
  if (key.length <= 12) return key;

  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function copyText(value: string, success: string): void {
  void navigator.clipboard.writeText(value).then(
    () => toast.success(success),
    () => toast.error("Unable to copy to clipboard"),
  );
}

export * as ClientDef from "./client-def";
