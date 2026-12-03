# Reading summaries and navigating tools

[Back to README](../README.md)

The specification links below point to the development branch. For release-specific rules, select your release's tag on GitHub if it includes OpenSpec.

## Commands

Run `/transcript-ui` or `/transcript-ui help` to see available commands and the installed version. Type `/transcript-ui ` with a trailing space to see subcommand completions. Use Tab to complete a name, such as `/transcript-ui se` → `/transcript-ui settings`.

## Expand tools and groups

Collapsed headers start with `▸`; expanded headers start with `▾`. A title or command can appear in both the compact summary and the expanded renderer. The summary shows available status and purpose and lets you fold the row again. A shared header would need to keep those details and that control without removing any of the renderer's content or controls.

Adjacent exploration calls, such as reads and searches, can form a group. Writes and edits can also group together. Groups start folded by default, including inside Code. Running calls and failures update the summary without changing the fold. Open a group to inspect its members; closing it hides them without changing which member outputs are expanded.

Groups can continue across completed assistant responses that contain only tool calls. Text, thinking, notices and streaming responses interrupt grouping. You can change which tools group in [settings](settings.md#grouping).

### Keyboard navigation

Run `/transcript-ui tools` or press **Ctrl+Shift+O**:

| Key | Action |
| --- | --- |
| ↑ / ↓ | Select a group or visible member |
| → | Expand the selected item, or enter an already open group's members |
| ← | Collapse the selected item, or select its parent if already closed |
| Enter / Space | Toggle the selected item |
| Escape | Return to the editor |

If your terminal cannot distinguish the shortcut, use the slash command. For mouse disclosure, use [Pi's native fullscreen mode](compatibility.md#input-support).

Pi's **Ctrl+O** remains its native bulk tool-output toggle. Bulk expand can open groups to reveal their outputs. Bulk collapse closes the member outputs without folding open group headers.

## Transcript notices

Supported background shell completions and binding reports fold to one line where Pi displayed them. Shell completions show the number of sessions and call out failures and unknown exit statuses.

Click the line in Pi native fullscreen to open the original card and use its controls. **Ctrl+O** also opens or closes these notices with the other output. Notices do not appear in the tool navigator. Pi's original display stays in place if the extension cannot identify the notice or use its renderer.

## Compaction

Each recorded compaction checkpoint has its own row, separated from preceding activity by a blank line:

```text
▸ Compacted from 42,123 tokens
```

Expand it to see the original summary, Pi's billing, and recognized explanations and usage notes explicitly linked to that checkpoint. Linked notices retain their renderer's layout. Checkpoint notices stay where Pi displayed them if they are unrecognized, unlinked, or cannot be placed inside the checkpoint. The recorded pre-compaction context size is distinct from tokens billed; it is not a measured reduction or an after-count.

Pi's native bulk output toggle also controls checkpoint details. In mouse-capable environments, click the header for independent disclosure. Checkpoints are not tool calls, do not join tool groups and are not included in the tool keyboard navigator.

The active provider-native checkpoint can show a conditional warning when it has no portable summary and its declared provider/API differs from the current model:

```text
▸ Compacted from 42,123 tokens · ⚠ Current model cannot reuse checkpoint
```

Changing models on the same declared provider/API does not by itself produce this warning. It is a display diagnostic, not a replay or authentication check. See the [compaction specification](https://github.com/isty2e/pi-transcript-ui/blob/master/openspec/specs/compaction-presentation/spec.md) for the reuse warning and fallback rules.

## Paths

File and directory path labels keep the first segment and as many nearby parent directories as fit before the filename. For example, as space narrows:

```text
packages/ui/src/components/forms/Button.tsx
packages/…/components/forms/Button.tsx
packages/…/forms/Button.tsx
packages/…/Button.tsx
```

A path that fits is left unabridged, apart from home and display normalization. Root prefixes such as `/`, `~/` and `C:\` are retained when space permits. If the start and filename cannot fit together, the start is shortened first. A filename that is itself too long is shortened in the middle to keep its beginning and end. Extremely narrow rows may leave room for little more than an ellipsis.

This applies to recognized path labels, including compatible custom file tools, not search patterns or arbitrary strings. **Command preview** controls shell commands separately; Raw does not disable path-label shortening.

Shortening does not change the path sent to the tool or Read file counts. Different paths can have identical abbreviated labels; expand the tool to see the original path.

## Purpose text

A short purpose may appear at the end of a row, after `—`. It is optional: the model may omit it when the command or path already explains the work. Missing purpose text does not produce a generic substitute and leaves more room for the description.

The purpose and its preceding `—` use the theme's `thinkingText` color, the same token as thinking blocks. Their appearance follows the selected theme; command and status colors remain separate.

If the tool view cannot attach, compatible calls can still supply and save purpose when intent is enabled. Pi's original cards do not show it; a working tool view can display it later, including after a reload. See [intent settings](settings.md#intent) for language and length controls.

## Counts and status

Counts depend on the tool and available result. There are no separate metric on/off settings.

Recognized action labels track the call's phase: `Run` before execution is confirmed, `Running` during execution and `Ran` once a final result is available. The same rule gives `Reading` / `Read`, `Writing` / `Wrote`, `Patching` / `Patched` and `Exploring` / `Explored`. Unknown activity keeps a neutral label; an old call is not assumed to be running merely because its session was reopened.

Completed tense records that a call ended, not that it succeeded. Failed calls keep the same completed verb with the existing error color and marker; group failures retain their separate failed count. Requested changes remain requests, and finishing an exec or input call does not establish process exit or application acknowledgement. Unrecognized tool names and titles inside original expanded output are unchanged.

### Read

Read counts describe returned text, not the full size of a file or the requested line limit.

```text
Read 3 files (420 lines)
Read 1 file (3 reads, 420 lines)
Read 3 files — 1 failed (partial 2/3: 420 lines)
```

- File counts distinguish requested paths without checking filesystem aliases. When a relative path has no known working directory for that call, the group shows a call count instead. Measurable returned text still contributes to the line total.
- Line totals add the returned text-body lines from each measured call. Repeated or overlapping reads count those lines again.
- `3 reads` distinguishes repeated calls from distinct files.
- `partial 2/3` means two of three calls contributed measurable counts. The denominator counts calls, not files.
- Images, errors, unfinished calls and ambiguous output are not counted as zero. An individual read can show `(lines unknown)`; a group with no usable counts omits the line total.

### Write

```text
Wrote notes.txt (42 lines)
Wrote empty.txt (0 lines)
```

A successful content write shows the size of the submitted text. A final newline does not add an extra line. This is not a change count: writing 42 lines may replace an existing file rather than add 42 new lines.

Failed or unfinished writes do not show this count. Custom writers that cannot be recognized or have no usable content may omit it. Counts for compatible custom writers assume they write the submitted content, not a transformed version of it.

### Edit and mutation groups

```text
Edited src/config.ts (+2 -1)
```

`+2 -1` means two added and one removed line in an available, complete single-file patch. When no reliable patch is available, the change count is omitted.

Group change totals add the available per-call patch counts, including patches from writes. They are not the net change to the filesystem: editing the same line twice can count it twice. Full Write content sizes are never added to these patch totals.

Recognized edit/write/patch groups use `Editing` while running and `Edited` once all calls settle; failures are marked separately. Groups count calls, not unique files. A partial total such as `(partial 1/2: +2 -1)` means only one of two calls supplied a usable result patch.

### Patch requests

Compatible patch inputs are recognized by their declared fields and content, without a provider registry. One native call still owns its original result and expanded output.

```text
Patched src/config.ts (requested +2 -1)
Patched old.ts → new.ts (requested +0 -0)
Patched 2 targets (requested +3 -1)
Patched old.ts (requested)
Edited 2 calls (requested 3 targets: +3 -1)
Patched src/config.ts — error (requested +2 -1)
```

**`requested` describes input, not confirmed filesystem changes.** Counts remain requests while running, after success or after failure; the native result determines the call's error marker. Context lines do not count as additions or removals. Deletions do not include the old contents, so a request containing a deletion omits the entire `+/-` total rather than reporting zero removed lines.

A target is one requested file-operation entry. Repeated entries for the same path count separately; a move is one entry retaining both paths. Groups count calls, not target entries. Patch-only groups can sum requested counts. Mixed edit/write/patch groups never add requested counts to applied-result totals; expand the members to see individual requests.

Transcript UI currently recognizes two request formats:

- **Envelope:** A direct object schema has a single patch payload field, `input`, `patch` or `patchText`, declared as a required string. The payload contains `*** Add File:`, `*** Update File:` or `*** Delete File:` sections between `*** Begin Patch` and `*** End Patch`. A move follows its Update header. Update hunks start with `@@` and have nonempty bodies with a space, `+` or `-` at the start of each line. `*** End of File`, if present, ends the Update section.
- **Single operation:** A direct object schema requires strings `type` and `path` and declares a string `diff`. `create_file` uses `+` lines; `update_file` uses the same hunk syntax as the envelope; `delete_file` has no `diff`.

Requests can use LF or CRLF and are limited to 65,536 UTF-16 code units, 4,096 lines, 256 target entries and 4,096 code units per path. Incomplete requests, control characters in a path, and ambiguous whitespace around envelope paths or move destinations keep the ordinary summary and native body.

### Shell sessions

Compatible `exec_command` and `write_stdin` calls use request-oriented summaries:

```text
Ran npm test
Ran npm test (exit 7)
Checked output
Sent input
```

A declared shell selects the preview syntax; it does not tell Transcript UI which executable the provider ran. Compact recognizes a single executable whose basename is `bash`, `bash.exe`, `zsh` or `zsh.exe`. For example, `/opt/homebrew/bin/zsh` selects zsh syntax, but `zsh -fc` is not a single executable name. With no supported declaration, the preview uses the first line.

An empty input string or omitted optional input checks for output; a nonempty string sends input without echoing it in the summary. Exit codes come from structured results for that call: `output` / `wall_time_seconds` / `exit_code`, `chunkId` / `wallTimeSeconds` / `exitCode`, or a matching `tool` with status `exited` and `output` / `durationMs` / `exitCode`. An exit code does not report the current state of a shell session. Expand the row to see the provider's original result.

### Codemode

Pi's native `codemode` and compatible JavaScript `exec` calls show verified tool calls in the transcript by default. With **Separate (nested)** and **Call & script output: Show**, a Code card opens like this:

```text
▾ Ran code read ×2, bash (3 calls) (1.2s)
  ▸ Call
  ▸ Read 2 calls
  ▸ Ran npm test (0.4s)
  ▸ Script output
```

Open **Call** to see the renderer's complete call component, which can include source controls and result content. Open an activity to inspect its tool result. Verified child calls use the renderer Pi selects, including both parts of the child card. If that renderer fails, the row can show Pi's generic display of the same request and result, or the available preview or status. Other activities and **Script output** stay in place.

A **Saved preview** shows retained content rather than the original renderer result. A **requested** diff shows what a patch asked to change, and `completion unknown` means the record does not confirm how the call ended.

**Script output** shows what the invocation supplied, separately from its child renderers. Native Codemode can show verified output items, sections from complete printed numbering, or combined output. Only the recognized native header at the start of the result can be omitted as framing. Compatible saved `exec` calls display their delivered text and images together, including status and informational blocks. To inspect output that Pi spilled to a file, use the path in its notice.

If another extension changes a compatible `exec` result before Pi saves it, **Separate (nested)** shows the saved output once the record is matched to that call.

Script output uses Pi's text and media rendering without a tool-card background or extra vertical padding. Inline child bodies omit only the identified Pi leading separator, preserving renderer spacing and horizontal output padding.

Complete JSON objects and arrays in Script output can be formatted with two-space indentation and inline arrays of scalars. Status and other identified informational blocks keep their text. Formatting is limited to 50 KiB and 2,000 logical lines across the result, both before and after formatting. If either version exceeds a limit or formatting fails, the text stays as supplied; these limits do not truncate output.

Choose **Tools & groups → Tool calls in Codemode → Original** to open the whole selected renderer. If **Call & script output** is set to **Hide** and there are no identifiable child calls, the Code row also opens the selected renderer, so print-only output stays available. A yielded row describes how that invocation returned. `wait` and unsupported compound calls keep their ordinary display.

With **Related activities**, adjacent Bash or PowerShell launches, compatible shell-session launches, and single-row Code calls can form one group, for example **Ran 3 calls**. Each member opens independently. Checking output or sending input to a running shell session is not a launch.

`×2` counts calls with the same name, `so far` refers to the latest activity during execution, and a child error does not necessarily mean the parent failed. `0 calls` means the recording is empty; a missing total means the activity count was unavailable.

#### Flat layout

**Separate (flat)** shows verified calls from the script alongside ordinary tools. A Read, a successful Code invocation with two Reads, and another Read can form one four-call group. With **No grouping**, they appear as four separate rows. Expand individual rows as usual.

With **Call & script output** set to **Show**, open **Script details** after the script's calls; if those calls are grouped, expand the group first. The details do not change the group or its call count. With **Hide**, a replaced script has no detail row.

A running, failed, yielded or unverified scope keeps an inspectable row. When Pi rebuilds the transcript, for example after reopening a session, switching branches, or compacting history, a nested script may stay separate because Pi did not save its outcome. An individual call can still appear even if only a preview or status is available.

See the [Codemode setting](settings.md#codemode) and the [code invocation specification](https://github.com/isty2e/pi-transcript-ui/blob/master/openspec/specs/code-invocation-presentation/spec.md).

### Failures and unavailable counts

`— error` marks an individual failure; `— N failed` marks failures in a group. Failure status and partial measurement are separate: a successful call may still have no usable count.

A measured zero can display as `0 lines`. An image can display as `(image)`, even with a text caption; missing output does not count as zero. A group can total generic text output only if every member has a usable text count. Read groups can show partial totals as described above. On narrow screens, some labels or totals may be clipped; expand the tool to inspect the original result.

When a rule groups calls without a shared recognized operation, the heading shows `Calling · 2 calls…` while a call is running or `Called · 2 calls` once both finish with known outcomes. A group that ends with a cancelled call shows `Tools · 2 calls — 1 cancelled`. These headings omit line and change totals.

Bash, PowerShell, recognized shell-session calls and recognized Code invocations do not add output-line totals to their rows or groups.

## Tool duration

Completed individual tool summaries show recorded execution time by default, after other metrics and before purpose text:

```text
Read src/config.ts (12 lines) (0.1s)
Ran npm test (exit 0) (2m 5s) — Verify changes
Ran code read ×2 (2 calls) (1.2s)
```

Time comes from Pi's recorded final `durationMs`, available for top-level calls from Pi 1.1.0. Codemode activities use their observed terminal duration, or their supplied recorded duration when only metadata is available. Missing or unusable values, partial results and older saved calls without timing omit it; they do not imply zero. A recorded zero displays as `0.0s`. There is no separate live clock or fallback to provider receipt text. Shell-session time describes that `exec_command` or `write_stdin` invocation, not the lifetime of the process it may leave running. Groups do not sum member times, which can overlap.

Turn **Summary details → Tool duration** off to hide time on every individual summary, including codemode. The whole timing token is omitted if it cannot fit within the row's fixed content and width limit. The setting does not suppress timing supplied by the original expanded renderer. See the [setting](settings.md#tool-duration).

## Command previews

In **Compact** mode, long or multiline Bash commands and recognized zsh requests can keep several command names and separators visible instead of spending all the space on the first command's arguments. Simple newline-separated commands use `↵`; newlines after `&&`, `||` or `|` retain that operator, and backslash-newline continuations outside single quotes do not create another command.

For example, three lines containing `set -euo pipefail`, `npm test` and `git diff --check` can appear as:

```text
Ran set -euo pipefail ↵ npm test ↵ git diff --check
```

Shell settings such as `set` are displayed as ordinary commands, not hidden or classified as setup.

| Marker | Meaning |
| --- | --- |
| `↵` | A newline separating outer commands |
| `…/name` | A slash-shaped argument was shortened |
| `[env]` | Environment assignments were abbreviated |
| `$(…)` | Command-substitution contents were omitted |
| `cat […]` | A confirmed heredoc was omitted, or the command has an unsupported remainder |
| `if […]` | An unsupported remainder is shown without its details |
| `[+N]` | Exactly N additional commands were omitted |
| `[more]` | More syntax was omitted, but the full omitted command count is unknown |
| `…` | Text was clipped to fit |

Slash-shaped arguments can be shortened even when they are not filesystem paths. A preview shows requested syntax, not which branches actually executed. It is not a copyable replacement command. Neither mode is secret redaction; sensitive argument values may remain visible.

Compact Bash previews use Pi's syntax colors from the original command; generated markers use the theme's muted color. Coloring is best effort: retained text with verified original-source positions keeps its syntax colors, while opaque regions remain plain. Oversized or control-bearing commands and unsupported highlighting output can still leave the whole preview uncolored. Failed rows keep their error color. Zsh, Raw and PowerShell previews do not apply shell syntax colors.

Confirmed heredocs are omitted locally, so their surrounding commands remain visible. For example:

```bash
cd foo && python <<'PY' | grep -i "bar"
print("bar")
PY
git status
```

With enough space, the preview is:

```text
Ran cd foo && python […] | grep -i "bar" ↵ git status
```

When the preview cannot confirm the boundary of a heredoc or control construct, it can keep an earlier command followed by one opaque remainder, such as `Ran npm test ↵ repeat […]`. Compact Bash uses syntax colors where possible; zsh stays plain. For the recognized syntax and fallback rules, see the [command preview specification](https://github.com/isty2e/pi-transcript-ui/blob/master/openspec/specs/command-previews/spec.md).

Choose **Raw** in [command preview settings](settings.md#command-preview) to show the first line without compact transformations. PowerShell uses first-line previews in either mode.
