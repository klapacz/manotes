---
name: dust-forward
description: Run full validation, advance dust to this thread's completed change, and ask before pushing to all remotes.
---

# Dust forward

Identify the completed change or stack tip in the thread's workspace. Inspect its status and diff; ask if the target is unclear. Preserve unrelated work.

## Validation

Invoking this skill authorizes these commands on the target contents. Include any newly added suites. Failures block submission; fix them and rerun on the final contents.

```sh
scripts/nix-develop -c vp check --fix
scripts/nix-develop -c vp test run --exclude 'apps/cli/**' --exclude 'apps/web/**' --exclude 'packages/date-time-picker/**'
scripts/nix-develop -c pnpm -r --if-present test
```

## Submission

Move `dust` with `jj bookmark move dust --to <change-id>`. Stop if it would move backwards or sideways. Do not rebase or move other bookmarks or workspaces.

List remotes with `jj git remote list`. Dry-run each with `jj git push --remote <remote> --bookmark dust --dry-run`. Stop on failure or if no remotes exist.

Report validation results and ask: "Submit dust at <commit> to all configured remotes, <names>?" Wait for approval. If declined, leave dust moved locally.

Before pushing, verify the validated commit and remotes are unchanged. Otherwise revalidate and renew approval. Push only dust to each remote with `jj git push --remote <remote> --bookmark dust`. Stop on failure and report successes and remaining remotes. Do not settle the thread.

## Deploy

Only deploy when the user explicitly requests it.

Before deploying from a secondary JJ workspace, ensure `apps/worker/.env.prod` exists (copy it from the main checkout without printing its contents if missing).

Run:

```sh
scripts/nix-develop -c vp run worker#deploy --yes --no-input
```

Pass `--yes` so `alchemy deploy` skips its interactive confirmation prompt (which otherwise hangs non-interactive runs) and `--no-input` to disable TUI spinners and fail fast on unexpected prompts. Do not insert `--` before `--yes` (`vp run` forwards `--` verbatim, causing Alchemy to treat `--yes` as a positional `<config>` path).
