# Settings reference

[Back to README](../README.md)

Run `/transcript-ui settings` inside Pi. The first row shows the profile this window is using. Each profile holds all of this extension's settings, including its grouping rules, widths, and tool purpose options.

- **Appearance** — Transcript appearance, individual tool row style and error highlight.
- **Tools & groups** — Grouping rules, tool lists and how to show Codemode calls and script details.
- **Summary details** — Display widths, command previews and tool duration.
- **Tool purpose** — Purpose generation, language and length.

**Back** and Escape keep your draft when leaving a category. **Save** saves the draft to this profile and applies it here. **Cancel** or Escape at the main menu discards unsaved changes.

## Profiles

You start with **Default**. To try another setup without losing yours:

1. Edit the settings you want to try, then choose **Save as new profile…**. This saves and uses the draft under a new name. The original stays as last saved.
2. For a clean setup instead, choose **Profile → New from defaults…**, name it, and pick a starting appearance.
3. To return, choose **Profile → Use Default** (or the name of your original profile). No additional Save is needed.

Before switching away from unsaved edits, the editor asks whether to save them, discard them, or keep editing. **Manage profiles…** renames or deletes saved profiles. To delete the profile in use or selected for startup, use another profile first. Names must be distinct and fit on one line, with at most 64 characters.

**Use** also selects the profile for new sessions. Other open windows keep their current settings. If the startup selection differs, the editor shows it separately; a regular **Save** edits this window's profile without changing the startup selection.

## Grouping

Choose **Style** to control what happens to calls that match no rule. **Rules only** leaves them separate; **No grouping** also turns off the rules. Inactive lists and rules stay editable and are kept when you switch styles.

Choose **Rules** to add a rule or select one to edit, move, or delete it. Rules are tried from top to bottom. In a rule, **Match any** lists exact tool names and recognized operations; each entry can be changed or removed. **Edit heading…** can replace the automatic **In progress** or **Completed** wording. **Use default (Auto)** resets one phase.

**Done** keeps the rule in the current draft. Escape from the rule discards its edits; **Save** on the main screen applies the draft. Rules and the file use the same settings.

### Tool lists

Enter one exact tool name per line, not the displayed label: for example, `read`, not `Read`. Custom and MCP tools use the names supplied by their extensions or servers. A name cannot appear in more than one of the three lists.

| Menu option | JSON key | Default |
| --- | --- | --- |
| Exploration tools | `grouping.exploration` | `read`, `grep`, `find`, `ls` |
| Mutation tools | `grouping.mutation` | `edit`, `write` |
| Standalone tools | `grouping.standalone` | Empty |

A custom Edit or Write can join the Mutation group automatically even if its name is unlisted. The six default names work differently: if you remove `edit` from Mutation and leave it out of Exploration, only an explicit rule can group it. To keep a tool separate even when a rule matches, remove it from both lists and add it to **Standalone tools**.

The lists control grouping, not what a call did. Suppose two adjacent calls are both Edits, but their tool names are `read` and `edit`. The default lists keep them separate under both **Related activities** and **Same operation**. A rule matching the **Edit** operation can group them together. Both calls still count as edits. In a mixed group, Activity describes each kind of work and Call counts it.

### Grouping styles and rules in the settings file

When editing the [settings file](#settings-file), use the following values in the `grouping` object:

| `grouping.style` | What happens to calls without a matching rule |
| --- | --- |
| `"related"` (default) | Group related work, such as neighboring reads and searches, web requests, or shell launches and single-row Codemode calls. |
| `"same-operation"` | Within an automatic group, keep different operations separate, such as shell launches and Codemode calls. Calls without a recognized operation stay separate. |
| `"rules-only"` | Keep unmatched calls separate. No rules means no groups. |
| `"none"` | Keep all calls separate, including calls that would match a rule. |

For example, this `grouping` object keeps the default lists and adds separate rules for file changes and Bash:

```json
{
  "exploration": ["read", "grep", "find", "ls"],
  "mutation": ["edit", "write"],
  "standalone": [],
  "rules": [
    { "matchAny": { "operations": ["file-change"] } },
    { "matchAny": { "tools": ["bash"] } }
  ]
}
```

A rule accepts exact tool names (`tools`), recognized operations (`operations`), or both. One matching entry is enough. If several rules match the same call, the first matching rule in the array wins. The Standalone list still takes precedence. Calls assigned to the same rule group only when adjacent. A call that falls back to the automatic style does not join a rule's group, even if both groups have the same heading.

Operation selectors are `read`, `search`, `list`, `file-change`, `write`, and `edit`. `file-change` covers Writes and Edits, including edits submitted as patches. `search` covers both content and path searches. A name-only match does not establish a file operation, and Transcript UI does not inspect shell commands for file changes.

**Older `patch` rules:** The editor offers one **Edit** operation. In a settings file, `"operations": ["patch"]` now means `"operations": ["edit"]`. If you had separate rules for `patch` and `edit`, the first one now matches both kinds of request. To give `apply_patch` its own group, put a rule with `"tools": ["apply_patch"]` above the Edit rule. This matches the exact tool name, even when the operation is unknown.

Loading settings leaves the file untouched. The next time Transcript UI saves the file, it writes `edit` in place of the old operation selector in every profile, even if you changed only an unrelated setting. It keeps the rules in order, with their own headings and exact tool names.

To prefix a group's summary, add `"heading": { "inProgress": "Checking", "completed": "Checked" }` next to the rule's `matchAny`. A finished Activity group could show `Checked · Read 2 files`. Omit either field to use the automatic wording for that phase. Each heading is one line of up to 48 characters and can shorten to fit. Cancelled groups and groups with unknown completion use the automatic wording.

Do not add `style` or `rules` for the default behavior. Older releases reject fields they do not support. To revert to a version without rule headings, remove each rule's `heading`. For a version without styles and rules, remove `style` and `rules`.

## Intent

Intent is the optional purpose text at the end of a summary.

Tools without a compatible schema keep their original inputs. Freeform custom tools do not show a missing-schema warning.

| Menu option | JSON key | Default | Values |
| --- | --- | --- | --- |
| Generate purpose | `intent.enabled` | On (`true`) | On / Off |
| Language | `intent.language` | `auto` | `auto`, `en`, `zh-CN` |
| Generation length | `intent.maxLength` | 48 | Integer, clamped to 16–256 Unicode code points |

Turning off purpose generation hides purpose text immediately without deleting it from history. Requests that belong to a run already in progress keep the policy used for its prompt. See [intent prompt composition](compatibility.md#intent-prompt-composition).

`auto` asks for the user's language; `en` asks for English and `zh-CN` for Simplified Chinese. These settings guide the model; they do not require every call to include a purpose or translate previously saved text.

Generation length and display width are different limits. Generation length counts Unicode code points; display width counts terminal columns. For example, many CJK characters occupy two columns. Display clipping does not change the tool's arguments or output.

## Widths

| Menu option | JSON key | Default | Values |
| --- | --- | --- | --- |
| Total row width | `display.rowMaxWidth` | Auto (`"auto"`) | `"auto"` or an integer, 1–4096 terminal columns |
| Command display width | `display.commandMaxWidth` | 120 | Integer, 1–4096 terminal columns |
| Purpose display width | `display.intentMaxWidth` | 48 | Integer, 1–4096 terminal columns |

**Total row width** defaults to **Auto**, which fits tool summaries between Pi's left and right output padding. Group and Code indentation use space inside those margins and don't shift the right edge. Set a number to cap the whole summary, including its indentation, marker, and status. Existing numeric settings keep their caps. Neither choice limits expanded output.

Command and purpose widths are separate caps, not reserved columns. As space runs out, summaries keep the action and failure status ahead of optional duration and purpose. Very narrow rows may show only a status.

Before downgrading to a release without **Auto**, replace `"auto"` with a number in every profile's `display.rowMaxWidth`.

## Tool duration

| Menu option | JSON key | Default | Values |
| --- | --- | --- | --- |
| Tool duration | `display.toolDuration` | On (`true`) | On / Off |

When enabled, individual summaries show Pi's recorded final execution time when available and space permits. The same option applies to codemode, shell sessions, file operations and generic tools. Turning it off hides time on all of these summary rows, not just codemode. See [duration semantics](usage.md#tool-duration).

This option does not alter group headers or the original expanded rendering. Native `Elapsed` or `Took` text can still appear when a tool is expanded. Extension releases predating this option reject its JSON key; remove `display.toolDuration` if reverting to one of those releases.

## Command preview

| Menu option | JSON key | Default | Values |
| --- | --- | --- | --- |
| Command preview | `display.commandPreview` | Compact (`"compact"`) | Compact (`"compact"`) / Raw (`"raw"`) |
| Missing shell | `display.missingShell` | Auto (key omitted or `"auto"`) | Auto / Bash (`"bash"`) / Zsh (`"zsh"`) / None (`"none"`) |

**Compact** shortens supported Bash syntax and recognized zsh requests to keep command names and separators visible. See the [preview rules and markers](usage.md#command-previews).

**Raw** shows the first line within the same width limits, without compact structure, path, environment or substitution transformations. `[…]` marks omitted lines containing non-whitespace source; trailing blank or whitespace-only lines do not add the marker. Both modes remove terminal formatting and normalize line controls for display. See the [preview details](usage.md#command-previews).

PowerShell uses the raw first-line form in either mode. Neither mode changes execution or expanded output.

**Missing shell** applies only in Compact mode when a complete `exec_command` request omits `shell`. In **Summary details**, **Auto** shows the syntax selected from `SHELL` when the extension loaded: `Auto (bash)`, `Auto (zsh)` or `Auto (none)`. This also applies when reopening a saved session.

Choose **Bash** or **Zsh** if your tool uses a different shell from Pi’s environment. **None** keeps the raw first line for calls without a shell. An explicit `shell` always takes precedence, including unsupported values such as `pwsh`.

Version 0.7.4 rejects the new key. Before downgrading, set **Missing shell** to **Auto** and save each affected profile to remove the key.

## Transcript appearance

In the terminal, **Appearance** shows a **Preview** below the settings. Use the arrow keys to change a setting and see the sample in your Pi theme. The sample updates before you save.

| Menu option | JSON key | Default | Values |
| --- | --- | --- | --- |
| Transcript appearance | `display.messageAppearance` | Classic (key omitted) | Classic (`"pi"`), Codex-like (`"codex"`), Claude-like (`"claude"`) |
| Tool row style | `display.toolRowStyle` | Preset (key omitted) | Preset, or any of the three styles above |
| Tool caption format | `display.toolCaptionFormat` | Follow style (key omitted) | Activity (`"activity"`), Call (`"call"`) |
| Error highlight | `display.toolFailureEmphasis` | Style default (key omitted) | Custom parts: `"icon"`, `"name"`, `"arguments"` |
| User message background | `display.userMessageBackground` | Preset (key omitted) | Theme color (`"theme"`), Subtle (`"subtle"`), None (`"none"`) |
| User message padding | `display.userMessagePadding` | Preset (key omitted) | Padded (`"padded"`), None (`"flush"`) |
| Block spacing | `display.blockSpacing` | Preset (key omitted) | Normal (`"normal"`), Compact (`"compact"`) |
| Tool output spacing | `display.toolOutputSpacing` | Preset (key omitted) | Native gap (`"native"`), Inline (`"inline"`) |
| Notice title color | `display.noticeTitleColor` | Preset (key omitted) | Terminal default (`"terminal"`), Theme text (`"text"`), Muted (`"muted"`) |
| Compaction title color | `display.compactionTitleColor` | Follow Notice (key omitted) | The same colors as Notice title color |
| Working indicator | `display.workingIndicator` | Preset (key omitted) | Preset, Pi default (`"pi"`), or Static (`"static"`) |

**Classic** keeps Pi's user message color and padding. **Codex-like** marks user messages with `›` and replies with `•`, shades the padded user card, and places supported expanded tool output directly below its heading. Tool and group headings keep their bullets when opened. A folded group previews up to three member requests, with a count of remaining calls when it fits.

**Claude-like** marks user messages with `❯` and replies with `⏺`. It shades the user message lines without padding the card. Tool summaries put the request target in parentheses when available, as in `⏺ Bash(git status --short)`. Group headings are indented instead of marked with an arrow; opening a group reveals its calls below the heading.

**Tool row style** overrides only the summaries of individual calls, including calls inside Code. An explicit choice stays in effect after a preset change; choose **Preset** to use its default again. Switching styles leaves grouping rules, open groups, and expanded tool bodies unchanged.

**Tool caption format** changes wording without changing the markers or colors. **Activity** uses verbs such as `Editing notes.txt` and `Edited 4 files`. **Call** uses a fixed name for one call, such as `Edit(notes.txt)`, and counts groups, such as `4 edit calls`. **Follow style** uses Activity for Classic and Codex-like and Call for Claude-like. An explicit choice stays selected across appearance changes.

**Error highlight** controls which parts of a failed caption use the Pi theme's error color. Classic defaults to coloring the full caption except the purpose; Codex-like and Claude-like color the icon and action or name. Custom choices stay set when you switch styles.

Version 2 stores the parts as an array, such as `["icon", "name"]` or `[]` for no error color. An older `"error-text"` selection now colors the name, and `"marker-and-text"` colors the icon and name. Before downgrading to a release without Tool caption format, remove `display.toolCaptionFormat`.

Codex-like and Claude-like use the theme's success color on the marker when a tool reports successful completion. For `exec_command` and `write_stdin`, they also need a confirmed zero exit; a nonzero exit alone is not a tool failure. Code's aggregate header stays neutral unless the invocation itself fails.

**User message background** and **User message padding** are independent. **Theme color** uses the Pi theme's user message color; **Subtle** uses the same theme surface as pending tool output. Padding adds a row above and below the message. With **None** for background, those rows use the terminal's background.

**Block spacing** shows a blank line before supported blocks in **Normal** and omits it in **Compact**. This includes tool groups, ordinary notices such as background shell completions, and checkpoints. A notice still separates tool groups in Compact.

**Tool output spacing** controls only the gap above a compatible expanded tool body, including Code tool calls. Neither option removes blank lines inside content or between prose and a following visible thinking block. Unrecognized layouts keep their native spacing.

An explicit choice stays with its profile when you change appearance. Choose **Preset** to follow the new default. Both alternate presets align wrapped messages; fullscreen selection includes any role marker it covers.

Before downgrading to a release without these four options, remove `userMessageBackground`, `userMessagePadding`, `blockSpacing`, and `toolOutputSpacing` from every `display` section. The earlier release won't load the settings file if any of these keys remain.

To mute checkpoints without changing other notices, leave **Notice title color** at **Preset** and choose **Muted** for **Compaction title color**. **Follow Notice** uses the effective Notice title color. All current presets use the terminal default foreground; **Theme text** and **Muted** use the active Pi theme. The setting colors titles generated by Transcript UI. A reused renderer line keeps its original colors, as do disclosure markers, status, warnings and expanded content.

Before downgrading to a release without these options, remove `display.noticeTitleColor` and `display.compactionTitleColor` wherever they are present.

**Working indicator** changes the marker beside Pi's working text. With **Preset**, Codex-like alternates `•` and `◦` every 600 ms, Claude-like shows an animated star, and Classic uses Pi's indicator. Choose **Pi default** for Pi's indicator in any appearance, or **Static** for a fixed `●`. Focus the setting to preview it.

Save or Use applies the choice in this window. Hosts without Pi's working indicator API keep their existing display. Extensions that customize this indicator share the same Pi setting; the last change takes effect. Remove `display.workingIndicator` before reverting to a release that does not recognize it.

To restore the default appearance, select **Classic** and reset the independent appearance options to their inherited values.

## Codemode

| Menu option | JSON key | Default | Values |
| --- | --- | --- | --- |
| Tool calls in Codemode | `display.codemode` | Separate (flat) (`"flat"`) | Separate (nested) (`"items"`) / Separate (flat) (`"flat"`) / Original (`"native"`) |
| Call & script output | `display.showCodeSections` | Hide (`false`) | Show (`true`) / Hide (`false`) |

In **Tools & groups**, **Separate (nested)** keeps tool calls inside the Code card. **Separate (flat)** replaces an eligible card with its verified calls, which can join neighboring tool groups. **Call & script output** controls script details, including failures of scripts whose cards Flat replaces. **Original** opens the whole renderer Pi selects and leaves the saved Show/Hide choice in place. Both settings are per profile. They apply to Pi Codemode, compatible JavaScript `exec` calls and their `wait` continuations. See [browsing Codemode and exec](usage.md#codemode).

These defaults apply to all starting appearances and to omitted fields in existing settings. If your file used the old Show default by omitting the key, select **Show** to save it explicitly.

The older indentation-only `"flat"` setting now brings verified calls into the transcript. To keep them inside the Code card, choose **Separate (nested)**. Before downgrading to a release without **Call & script output**, remove `display.showCodeSections` wherever it is present.

## Settings file

You do not need to edit JSON to use the settings menu. For manual editing, the default file is:

```text
~/.pi/agent/extensions/pi-transcript-ui/settings.json
```

If you configure a different Pi agent directory, the `extensions/pi-transcript-ui/settings.json` suffix is relative to that directory. Set `PI_TRANSCRIPT_UI_SETTINGS` before starting Pi to override the complete file path.

The file is created only when you save. After editing it outside Pi, run `/reload` to load the selected profile. If the editor reports that the file changed, reopen it before retrying.

### Default configuration

```json
{
  "version": 1,
  "grouping": {
    "exploration": ["read", "grep", "find", "ls"],
    "mutation": ["edit", "write"],
    "standalone": []
  },
  "intent": {
    "enabled": true,
    "language": "auto",
    "maxLength": 48
  },
  "display": {
    "rowMaxWidth": "auto",
    "commandMaxWidth": 120,
    "intentMaxWidth": 48,
    "commandPreview": "compact",
    "toolDuration": true,
    "codemode": "flat",
    "showCodeSections": false
  }
}
```

### Named profiles

Existing version-1 settings load as **Default** without rewriting the file. Version 2 stores `activeProfile` as an ID and `profiles` as a list of entries with `id`, `name`, and `settings`. Each entry's `settings` has the same grouping, intent, and display objects, with no inner version. IDs and names must be unique. Keep the ID when renaming a profile.

A second profile, a renamed Default, or a custom highlight array requires version 2. Older versions of the extension cannot read version 2; keep a version-1 copy if you need to downgrade. All profiles share the 1 MiB file limit.

See the [settings specification on the development branch](https://github.com/isty2e/pi-transcript-ui/blob/master/openspec/specs/transcript-settings/spec.md) for file validation and save behavior.
