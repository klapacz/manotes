import type * as Api from "@manotes/api";
import type { Definitions } from "./setup.ts";

type Input = {
  readonly definitions: Definitions;
  readonly name: string;
  readonly path: string;
  readonly graph: string;
};

// Manotes scripts cannot import local modules. Keep all record creation in this one atomic call.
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

  const instructionsId = await api.createRecord({ _tag: "note" }, [
    { kind: "prop.set", propId: kind, value: { _tag: "enum", val: instructions } },
    { kind: "prop.set", ruleId: rule, propId: botLink, value: { _tag: "link", val: botId } },
    { kind: "prop.set", ruleId: rule, propId: pathId, value: { _tag: "text", val: path } },
  ]);

  const markdown = [
    heading,
    "AGENTS.md is generated. Never edit it directly.",
    `Your bot ID is \`${botId}\` in Manotes graph ${JSON.stringify(graph)}. To change your instructions, use the \`bots-cli\` skill to edit your Instructions page (\`${instructionsId}\`) and sync only your bot.`,
    "## Memory in Manotes",
    `At the start of each conversation, use the \`manotes-cli\` skill to load unarchived notes with Bot (\`${botLink}\`) = \`${botId}\` and Kind (\`${kind}\`) unset. Never read or edit another bot's memory.`,
    "Before finishing a task, automatically save what will help you assist the user in future conversations. Remember relevant personal circumstances and changes, durable preferences, decisions and their reasons, open commitments, recurring workflows, verified fixes and environment quirks.",
    "Record only what the user shared or the task verified. Include the date and source. Skip speculation, secrets, transcripts and temporary details. Never seek out unrelated information for memory.",
    `Update existing notes when facts change or commitments close. Avoid duplicates. Save new memories as ordinary unarchived notes with top-level Bot = \`${botId}\`, no Kind and no H1. Briefly report what you saved as pending in Review.`,
  ].join("\n\n");

  await api.editRecord(instructionsId, [{ kind: "body.append", markdown }]);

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

  return botId;
}
