---
name: bots-cli
description: Update your own Manotes instructions, sync a bot's generated AGENTS.md, or create a bot.
---

The Manotes Instructions page is the source of truth. Never edit `AGENTS.md` directly. Sync replaces it.

1. Use the graph, Bot ID and Instructions page ID in your instructions. If the page ID is missing, follow the bot page's Instructions link. Both pages have the same title.
2. Use the `manotes-cli` skill and `manotes execute --graph <graph> --target client`. Verify the page is unarchived with Kind = Instructions, the expected Bot link and the correct absolute Path. Edit the page with `api.editRecord` and a unique `body.replace`. Reread the result.
3. Run `bots sync --graph <graph> --bot <botId> --target client --yes` with the Bot page ID. This includes this client's pending edits. Report the sync result and what is pending in Review.

Use `--target main` only for merged instructions. It can replace pending changes locally. Omit `--bot` only when asked to sync all bots. In that case omit `--yes`, inspect the file list and confirm only if every write is intended.

To create a bot, run `bots new "Name" --path /absolute/directory`. Customize its Instructions page and sync using the printed Bot ID. Use `bots setup` to check or create missing definitions. Both commands default to graph `manotes` and accept `--graph <graph>`.
