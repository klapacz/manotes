---
name: dust-forward
description: Validate and advance dust, ask before pushing to all remotes, then rebase idle workspaces onto the pushed commit.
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

Move `dust` with `jj bookmark move dust --to <change-id>`. Stop if it would move backwards or sideways. Leave other bookmarks untouched. Wait until all pushes succeed before rebasing any workspaces.

List remotes with `jj git remote list`. Dry-run each with `jj git push --remote <remote> --bookmark dust --dry-run`. Stop on failure or if no remotes exist.

Report validation results and ask: "Submit dust at <commit> to all configured remotes, <names>?" Wait for approval. If declined, leave dust moved locally.

Before pushing, verify the validated commit and remotes are unchanged. Otherwise revalidate and renew approval. Push only dust to each remote with `jj git push --remote <remote> --bookmark dust`. Stop on failure and report successes and remaining remotes. Do not settle the thread.

## Rebase idle workspaces after push

Only continue after every configured remote accepted the push. Use the validated commit ID as `<tip>`. If local `dust` has moved since the push, stop and report it.

1. List all workspaces with `jj workspace list`, including the default and current workspaces. Resolve each directory and run `jj status` there to account for local edits. Skip and report inaccessible workspaces and stale copies whose edits you cannot safely account for.
2. In each workspace, inspect `jj log -r '(<tip>..@) ~ empty()'`. Any result means the workspace has work outside the pushed history. Leave it alone, even if `@` itself is empty.
3. Skip empty working copies already directly based on `<tip>`. If `@` is in `::<tip>`, run `jj new <tip>` there to avoid rewriting published history. Otherwise rebase only the idle working copy with `jj rebase -r @ -d <tip>`. Skip and report any move that would rewrite unrelated descendants or move bookmarks.
4. Run `jj workspace update-stale` in affected workspaces that need it. Never discard local edits. Verify each moved workspace has an empty working copy directly above the pushed commit. Report moved and skipped workspaces separately from the push result.

## Deploy

Only deploy when the user explicitly requests it.

Before deploying from a secondary JJ workspace, ensure `apps/worker/.env.prod` exists (copy it from the main checkout without printing its contents if missing).

Run:

```sh
scripts/nix-develop -c vp run worker#deploy --yes --no-input
```

Pass `--yes` so `alchemy deploy` skips its interactive confirmation prompt (which otherwise hangs non-interactive runs) and `--no-input` to disable TUI spinners and fail fast on unexpected prompts. Do not insert `--` before `--yes` (`vp run` forwards `--` verbatim, causing Alchemy to treat `--yes` as a positional `<config>` path).

## Task follow-up

After a successful push and any requested deployment, suggest closing the tasks completed by this change. Link them by title. Follow [manotes-tasks](../manotes-tasks/SKILL.md#during-review-and-at-close) to review deferred notes and wait for Kornel's confirmation before marking tasks Done.

Look back at tuicr and the thread. Where did Kornel have to repeat himself or undo work? Find the earliest decision that caused the rework. Suggest a short edit to the [Manotes workflow](../manotes-workflow/SKILL.md) and say what the agent would have done differently in this task. If existing guidance failed, improve that line instead of adding another reminder. Skip one-off decisions. If nothing applies, omit the suggestions.
