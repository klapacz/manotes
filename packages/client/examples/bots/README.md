# Bots

Manage bot instructions in Manotes and sync them to local `AGENTS.md` files.

From the repo root, install with `nix profile add .#bots` or try
`nix run .#bots -- --help` without installing. For Home Manager, add
`inputs.manotes.packages.${pkgs.stdenv.hostPlatform.system}.bots` to `home.packages`.

[Connect the Manotes CLI](../../../../README.md#cli-with-nix) and keep a Manotes
device with target support connected. The default saved graph is `manotes`.
Pass `--graph NAME` before or after a subcommand to choose another graph.

```sh
bots setup
bots new "Research Assistant" --path /Users/kornel/.local/share/bots/research
bots sync --target client --bot "$BOT_ID"
```

Set `BOT_ID` to the Bot page ID printed by `bots new`.

1. `setup` checks the properties, Kind options, Instructions rule and Bots preset.
   It creates missing definitions. Run one setup at a time to avoid duplicates.
2. `new` creates two pages with the same title. Open the bot in the Bots preset
   and follow **Instructions** to edit its role and memory instructions. **Memory**
   opens the bot's notes. Use an absolute directory for `--path` and the Path
   property. Replace `/Users/kornel` with your home directory.
3. `sync` requires `--target`. Use `bots sync --target client` to include this
   client's pending edits. Use `bots sync --target main` for merged changes only.
   Merge the changes from `setup` and `new` in Review before syncing a new bot from main.

Use `--bot ID` to sync one bot. It must have exactly one unarchived Instructions
page with a Path unique to that bot. Omit `--bot` to sync all bots.
Sync lists the selected changes and asks once before writing. Pass `--yes` to
skip confirmation. Sync creates missing directories and writes each page's
Markdown to `AGENTS.md` in its Path directory. It skips unchanged files and
never deletes old files. All-bot sync skips pages without a Path.

Edit the Instructions page in Manotes. **Sync overwrites local edits.**

For development, run `vp run --no-cache @manotes/client#build` in the dev shell,
then use `node packages/client/examples/bots/cli.ts` in place of `bots`.
