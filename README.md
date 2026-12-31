# Manotes

Manotes is a local-first note-taking app with E2EE sync. Read [the blog
post](https://klapacz.dev/blog/0004-building-manotes-a-local-first-note-taking-app-with-e2ee-sync/) to learn more.

## CLI with npm

Install Node 24, then install a CLI tarball with npm. Node and `zk` are not bundled;
the CLI does not need `zk`. npm downloads the sandbox and WebSocket dependencies.

```powershell
npm.cmd install -g ./manotes-cli.tgz
manotes.cmd --help
```

On macOS and Linux, use `npm` and `manotes` without the `.cmd` suffix. On Windows,
use PowerShell and run the app's generated init command with `manotes.cmd` if
execution policy blocks npm's PowerShell wrapper.

Build a tarball from a checkout with dependencies installed:

```sh
scripts/nix-develop -c node apps/cli/bin/pack.mjs
```

The output is `apps/cli/dist/manotes-cli.tgz`. The Windows workflow builds it and
checks installation, SQLite migrations, sandboxed scripts, Unicode, and paths
with spaces. Attach the validated tarball to a GitHub release and use that asset's
URL with `npm.cmd install -g <tarball-url>`. The existing `cli-v0.1.0` release is
for the previous CLI.

## CLI with Nix

Run the CLI with `nix run github:klapacz/manotes/dust -- --help`, or install it with
`nix profile add github:klapacz/manotes/dust#manotes`. The package includes its runtime
and works without a checkout or development shell on `aarch64-darwin`, `aarch64-linux`,
and `x86_64-linux`.

For Home Manager, add `github:klapacz/manotes/dust` as the `manotes` flake input and
include `inputs.manotes.packages.${pkgs.stdenv.hostPlatform.system}.manotes` in
`home.packages`. Update with `nix flake update manotes`, then rebuild your configuration.

To connect the CLI, sign in at [dust.manotes.dev](https://dust.manotes.dev), open and
unlock your cloud graph, then choose **Set up CLI** from the graph menu. Run the
generated init command in a new empty directory. Dust has separate accounts and
graphs from sand; keep their CLI directories separate too.

The flake also exports [`bots`](packages/client/examples/bots/README.md) for syncing
bot instructions to local `AGENTS.md` files.

### CLI skills with Home Manager

The `skills` output exposes each skill directory with its reference files.
Add these links to your Home Manager module alongside the CLI packages.

```nix
home.file.".agents/skills/manotes-cli".source = inputs.manotes.skills.manotes-cli;
home.file.".agents/skills/bots-cli".source = inputs.manotes.skills.bots-cli;
```

`bots-cli` uses `manotes-cli` to edit Instructions pages, so include both for bots.

## Agent access

Open **Access** on an agent record to choose which records it can read on main
and its client branch. An empty filter allows all records. The filter applies
before sorting and limiting results. It also limits which definitions `listProps()`
returns. Visible records keep their properties, definitions, rule groups and
expectations even when the agent cannot query the corresponding records directly.
Links to records outside Access keep their IDs but omit their titles.

Filters and validation still use the full graph. For example, an agent that knows
a hidden record's ID can find visible notes linked from it. A property comparison
can also match a default from a hidden definition.

An agent can edit only records it can read at the time of the call. New Markdown
links and link property values, including defaults, must point to records the
agent can read before the write. Existing links to hidden records can stay.

Each create or edit must leave the record within Access. For example, an agent
with access to pages must include an H1 when creating a note. Await every write.
If `createRecord` or `editRecord` fails or is interrupted, Manotes discards
all writes from the run, even if the script catches the error.

Before saving to the client branch for Review, Manotes checks every changed
record again, including uploads. If any record falls outside Access or the
script fails, Manotes discards the run's writes. Earlier runs remain intact.

## Contributing

Feel free to open an issue if you would like to suggest or add something. PRs for larger changes without prior discussion in an issue will
be closed.

## License

Manotes is MIT licensed.
