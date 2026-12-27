import type * as Api from "@manotes/api";
import type { Definitions } from "./setup.ts";

type Input = {
  readonly definitions: Definitions;
  readonly name: string;
  readonly path: string;
  readonly graph: string;
};

// QuickJS has no imports. Keep all record creation in this one atomic call.
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction */
export async function createBot(api: Api.Methods, input: Input) {
  const { definitions, name, graph, path } = input;
  const { kind, bot, instructions, botLink, rule, path: pathId } = definitions;

  if (!name.trim() || /[\r\n]/.test(name)) throw new Error("Provide a single-line bot name.");

  const existing = await api.list({
    filter: [
      { _tag: "cmp", val: ["_tag", "=", "note"] },
      { _tag: "cmp", val: ["title", "=", name] },
      { _tag: "cmp", val: [["prop", kind], "=", { _tag: "enum", val: bot }] },
    ],
    limit: 1,
  });

  if (existing.length) throw new Error(`Bot "${name}" already exists.`);

  // Escape Markdown punctuation so the heading keeps the literal bot name.
  const heading = "# " + name.replace(/[!-/:-@[-`{-~]/g, "\\$&");

  const botId = await api.createRecord({ _tag: "note" }, [
    { kind: "body.append", markdown: heading },
    { kind: "prop.set", propId: kind, value: { _tag: "enum", val: bot } },
  ]);

  const memory = [
    heading,
    `Manotes graph ${JSON.stringify(graph)}: load unarchived notes with Bot (\`${botLink}\`) = \`${botId}\` and Kind (\`${kind}\`) unset at startup.`,
    "Update durable facts there. For new memories set top-level Bot, omit Kind and H1. Never store secrets or transcripts.",
  ].join("\n\n");

  const instructionsId = await api.createRecord({ _tag: "note" }, [
    { kind: "body.append", markdown: memory },
    { kind: "prop.set", propId: kind, value: { _tag: "enum", val: instructions } },
    { kind: "prop.set", ruleId: rule, propId: botLink, value: { _tag: "link", val: botId } },
    { kind: "prop.set", ruleId: rule, propId: pathId, value: { _tag: "text", val: path } },
  ]);

  const stream = {
    filter: [
      { _tag: "cmp", val: ["_tag", "=", "note"] },
      { _tag: "cmp", val: [["prop", "builtin:archived"], "=", { _tag: "bool", val: false }] },
      { _tag: "cmp", val: [["prop", botLink], "=", { _tag: "link", val: botId }] },
      { _tag: "cmp", val: [["prop", kind], "exists", false] },
    ],
    sort: "date",
    view: "full",
  };

  const url = encodeURIComponent(JSON.stringify(stream));

  await api.editRecord(botId, [
    {
      kind: "body.append",
      markdown: `[Instructions](./${instructionsId}.md)\n\n[Memory](stream:${url})`,
    },
  ]);
}
