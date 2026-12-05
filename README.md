# pi-transcript-ui

Choose how [Pi](https://pi.dev) displays messages, tool activity, and compaction checkpoints. Group adjacent calls or keep them separate. Fold calls into compact summaries with optional purpose text, or expand them to see Pi's original output.

Start with Classic, Codex-like, or Claude-like and save your display and grouping settings in profiles.

[Install](#install) · [Appearance](#appearance) · [Use](#use) · [Documentation](#documentation)

## Install

Requires Pi and Node.js 22.19 or newer. Pi 1.7.0 is the primary tested host; see [tested hosts and limitations](docs/compatibility.md#tested-hosts) for other versions.

Choose one installation method to avoid loading duplicate copies. Remove an existing installation before switching methods.

```sh
pi install npm:pi-transcript-ui
```

This registers the extension in your Pi user configuration. Start Pi in your project, or run `/reload` if it is already running.

<details>
<summary>Version pinning, GitHub and local installations</summary>

To pin the npm version:

```sh
pi install npm:pi-transcript-ui@0.6.2
```

To install a tagged release from GitHub instead:

```sh
pi install git:github.com/isty2e/pi-transcript-ui@v0.6.2
```

If switching from GitHub to npm, first remove the Git installation:

```sh
pi remove git:github.com/isty2e/pi-transcript-ui
```

For a local checkout, run `pi install` with the checkout's absolute path. Pi keeps a reference to that directory, so keep it in place while the extension is installed.

</details>

## Appearance

All six screenshots show the same example transcript in Pi's light and dark themes. The read group is folded; the edit group and test output are open. Click an image to see it at full size.
The gallery shows the current repository version. If your installed release predates these presets, use the local checkout option above to try them.

| Appearance | Light | Dark |
| --- | --- | --- |
| Classic (default) | [![Classic transcript in the light theme](docs/images/classic-light.png)](docs/images/classic-light.png) | [![Classic transcript in the dark theme](docs/images/classic-dark.png)](docs/images/classic-dark.png) |
| Codex-like | [![Codex-like transcript in the light theme](docs/images/codex-like-light.png)](docs/images/codex-like-light.png) | [![Codex-like transcript in the dark theme](docs/images/codex-like-dark.png)](docs/images/codex-like-dark.png) |
| Claude-like | [![Claude-like transcript in the light theme](docs/images/claude-like-light.png)](docs/images/claude-like-light.png) | [![Claude-like transcript in the dark theme](docs/images/claude-like-dark.png)](docs/images/claude-like-dark.png) |

To see a mixed setup, open `/transcript-ui settings` → **Appearance**. Set **Transcript appearance** to **Codex-like** and **Tool row style** to **Claude-like**. The preview shows Codex-like messages and group headings with Claude-like tool summaries before you save. See [appearance settings](docs/settings.md#transcript-appearance).

## Use

- **Inspect activity:** expand groups and their calls independently. Supported Codemode runs can show individual tool calls in the transcript, and compaction checkpoints have their own expandable rows.
- **Navigate tools and groups:** run `/transcript-ui tools` or press **Ctrl+Shift+O** where supported.
- **Try a profile:** run `/transcript-ui settings` to edit appearance, grouping, or Codemode layout. Use **Save as new profile…** to keep the original settings, and the **Profile** menu to switch back.

Run `/transcript-ui` for help and the installed version. Pi's native fullscreen mode lets you click to expand rows; see [input support](docs/compatibility.md#input-support).

Summaries and command previews are display aids, not executable replacement commands or proof that every displayed command ran. Tool execution, expanded tool output and session data remain Pi's own.

## Documentation

- [Reading summaries and navigating tools](docs/usage.md) — counts, status, command previews, shell sessions, Codemode and compaction.
- [Settings reference](docs/settings.md) — profiles, appearance, grouping, and summary options.
- [Compatibility and troubleshooting](docs/compatibility.md) — tested hosts, input support, tool compatibility and recovery.

The packaged guides describe the installed release. The repository contains the [OpenSpec behavior specifications](https://github.com/isty2e/pi-transcript-ui/tree/master/openspec/specs) and the [LikeC4 architecture model](https://github.com/isty2e/pi-transcript-ui/tree/master/architecture).

[pi-tool-views](https://github.com/isty2e/pi-tool-views) is an optional companion extension that customizes how Pi renders tool calls and results.
