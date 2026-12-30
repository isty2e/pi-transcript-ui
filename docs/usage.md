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

Pi's **Ctrl+O** remains its native bulk tool-output toggle. Bulk expand can open groups to reveal their outputs. Bulk collapse closes the member outputs without folding open group headers. Opening a Code card by hand reveals its sections and keeps their individual choices. **Ctrl+O** reaches the outputs in the current layout, including those offscreen.

## Transcript notices

When a supported notice has a folded line, Transcript UI can show it without the surrounding box. This includes tool-list updates, binding reports and background shell completions. Shell completions can also show session counts, failures and unknown exit statuses. A renderer that doesn’t distinguish a folded heading from a one-line body keeps its native card. Changing the wording or theme alone doesn’t open or close a notice.

Click the line in Pi native fullscreen to open the original card. If Pi opens it, click the heading to close it. Otherwise use the renderer's own controls. **Ctrl+O** opens or closes notices with the other output. Notices do not appear in the tool navigator.

In Pi-Bolt fullscreen, a notice can fold itself while Pi still considers it open. Click the folded line to reopen it. If the renderer leaves the click unhandled and the card stays folded, Transcript UI closes and reopens just that notice. This can reset the card's local state. **Ctrl+O** does not force this reset.

If the renderer offers only a folded card, Pi keeps that card. If it stops providing both the body and the folded card, Pi-Bolt may hide the entry or show the message's stored text.

## Compaction

Each recorded compaction checkpoint has its own row. [Block spacing](settings.md#transcript-appearance) adds a blank line before it in **Normal** and omits it in **Compact**:

```text
▸ Compacted from 42,123 tokens
```

Expand a checkpoint to see its summary, Pi’s billing, and any recognized explanations and usage notes linked to it. If Pi applies Markdown transformations to summaries, an extension can change or hide the displayed text without changing the saved summary.

Linked notices retain their renderer’s layout. Unrecognized notices and notices that can’t be linked or placed inside the checkpoint stay where Pi displayed them. The recorded pre-compaction context size is distinct from tokens billed; it is not a measured reduction or an after-count.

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

A short purpose may appear at the end of a row, after `—`. It is optional: the model may omit it when the command or path already explains the work. Missing purpose text leaves more room for the description. A tool's own `displaySummary` argument is not used as purpose. If a response is interrupted and Pi retries it, the new call doesn’t inherit the earlier purpose, even if the provider reuses the call ID.

The purpose and its preceding `—` use the theme's `thinkingText` color, the same token as thinking blocks. Their appearance follows the selected theme; command and status colors remain separate.

If the tool view cannot attach, compatible calls can still supply and save purpose when intent is enabled. Pi's original cards do not show it; a working tool view can display it later, including after a reload. See [intent settings](settings.md#intent) for language and length controls.

## Counts and status

Counts depend on the tool and available result. There are no separate metric on/off settings.

In Activity format, a queued or running edit reads `Editing`, and a finished edit reads `Edited`. A cancelled call or one with no confirmed ending uses the neutral form, `Edit`. The same wording applies when reopening a session, even if its result body is unavailable. Call format uses the operation name, as in `Edit(notes.txt)`. Shell launches keep their tool names. Choose the format under [Appearance](settings.md#transcript-appearance).

In Activity, each kind of work in a group has its own verb: `Read 2 files · Searching "TODO"`. A kind stays in progress while any of its calls is queued or running. Call format shows the count instead: `2 reads, 1 search`. Unrecognized operations count as tool calls in either format. Search and list summaries do not treat output lines as matches or directory entries.

Completed tense records that a call ended, not that it succeeded. Failed calls keep the same completed verb with the existing error color and marker; group failures retain their separate failed count. Requested changes remain requests, and finishing an exec or input call does not establish process exit or application acknowledgement. Unrecognized tool names and titles inside original expanded output are unchanged.

### Read

Read counts describe returned text, not the full size of a file or the requested line limit. When the call ends without a result body, the row can still describe the request. For example, `requested from line 50` gives a starting line without claiming how many lines came back.

```text
Read 3 files (420 lines)
Read src/config.ts (420 lines)
Read (3 calls; 420 lines from 2 reads) — 1 failed
```

- For Read, Edit and Write, Activity names a common requested target even if a call failed. One entry needs no base. To compare several relative paths, each needs a known base.
- `Reading 2 files`, `Editing 2 files` and `Writing 2 files` count distinct requested paths while every call is queued, running or successful. A completed file count requires all calls to have succeeded. If the paths can’t be compared or a call’s outcome is unknown, the heading can still count calls.
- Line totals include only measurable text bodies. If you read the same two lines twice, the group counts four lines. If two cards show the same verified Read, the group counts two lines and you can open each card separately. `420 lines from 2 reads` identifies the subset that contributed.
- Images, errors, unfinished calls and ambiguous output are not counted as zero. Without a usable count, the line total is omitted.

### Write

```text
Wrote notes.txt (42 lines)
Wrote empty.txt (0 lines)
```

A successful content write shows the size of the submitted text. A final newline does not add an extra line. This is not a change count: writing 42 lines may replace an existing file rather than add 42 new lines.

If a call has ended without a result body or confirmed success, `requested 42 lines` describes only the input. Active writes and returned error bodies don’t get that label. Custom writers that cannot be recognized or have no usable content may omit it. Counts for compatible custom writers assume they write the submitted content, not a transformed version of it.

### Edit and mutation groups

```text
Edited src/config.ts (+2 -1)
Edited 2 files (+3 -2)
Edited src/config.ts (partial 1/2: +2 -1)
Wrote notes.md · Edited (2 calls; partial 1/2: +2 -1)
```

Each **Edit** or **Write** total adds up the complete, single-file result diffs of successful calls. It counts changes per call, not the net change on disk. `partial 1/2` means one of two calls supplied a measurement. The other call might have failed, returned no diff or simply requested a different change. A measured zero counts; an unavailable measurement doesn’t.

If no applied measurement is available, **Edit** can show `requested +2 -1` when every request has a complete count. Requested changes never replace a partial result or get added to it.

### Patch requests

If Pi didn’t save a tool declaration, Transcript UI treats `apply_patch` as an **Edit** and looks for a patch in `input`. Calls without arguments still group with other edits, but won’t supply a filename or requested line count. A recorded declaration takes precedence. The original renderer still controls the expanded output.

```text
Edited src/config.ts (requested +2 -1)
Edited old.ts → new.ts (requested +0 -0)
Edited 2 targets (requested +3 -1)
Edited (2 calls; 4 requested targets)
```

Each file-operation entry counts as one requested target, including repeats. A move is one entry with both paths. Two successful edits of `[a, b]` and `[a, c]` have four entries but cover three files if the paths share a known base. Without that base the heading can still count the four entries. A move alone doesn’t establish a file count.

Context lines don’t count as changes. A deletion that omits the old contents has no requested line count, even when the path is known.

Transcript UI currently recognizes two request formats:

- **Envelope:** A direct object schema has a single patch payload field, `input`, `patch` or `patchText`, declared as a required string. The payload contains `*** Add File:`, `*** Update File:` or `*** Delete File:` sections between `*** Begin Patch` and `*** End Patch`. A move follows its Update header. Update hunks start with `@@` and have nonempty bodies with a space, `+` or `-` at the start of each line. `*** End of File`, if present, ends the Update section.
- **Single operation:** A direct object schema requires strings `type` and `path` and declares a string `diff`. `create_file` uses `+` lines; `update_file` uses the same hunk syntax as the envelope; `delete_file` has no `diff`.

Requests can use LF or CRLF and are limited to 65,536 UTF-16 code units, 4,096 lines, 256 target entries and 4,096 code units per path. Incomplete requests, control characters in a path, and ambiguous whitespace around envelope paths or move destinations keep the ordinary summary and native body.

### Shell sessions

When Pi saves no tool declaration, Transcript UI uses the standard interfaces for `bash`, `powershell`, `exec_command` and `write_stdin`. It assumes that `bash`, `powershell` and `exec_command` with a fixed launch signature run commands. It can’t detect a mode switch the tool doesn’t declare. If the declaration offers an inspection mode, the row needs enough information to rule it out before counting a command.

Transcript UI also recognizes launchers by their options. Even a renamed tool can qualify, for example if it requires a `cmd` string and offers a `tty` switch. A `cmd` field alone on an unfamiliar tool isn’t enough. For a tool with several actions, such as `write_stdin`, the arguments determine which action to show.

```text
Ran npm test
Started npm test
Ran npm test (exit 7)
Checked output
Sent input
Requested stop
```

For `exec_command`, **Compact** recognizes a `shell` argument whose executable name is `bash`, `bash.exe`, `zsh` or `zsh.exe`. For example, `/opt/homebrew/bin/zsh` selects zsh syntax. Other values, including `pwsh` and `zsh -fc`, keep the raw first line.

When a complete request omits `shell`, [Missing shell](settings.md#command-preview) defaults to the `SHELL` of the Pi process viewing the transcript, even for a saved session. If that value is unsupported or unset, you see the first line. Transcript UI waits for the full arguments before assuming a shell, so it won’t guess from a partial stream or truncated record. The preview does not tell you which executable the provider ran. For example, a blank first line followed by `pwd` can appear as `↵ pwd` with Bash or zsh syntax. Raw shows `[…]` for the omitted remainder.

For `write_stdin`, empty or omitted optional text checks for output. Nonempty text, even a space, sends input. The summary never repeats that input. A stop request says **Requested stop** even if the process had already exited. A known option set to `null` is inactive. An empty input string or a zero wait still conflicts with a stop. If the tool rejects the request, the row shows the failure.

If the call supplies an unfamiliar option or the declaration leaves two possible session IDs, the summary keeps the tool name instead of guessing. An unused field that can only be `null` doesn’t compete.

A completed output check says **Received output** or **No new output** when the result identifies the output. Otherwise it says **Checked output**. An automatic background shell notice uses the same wording and counts sessions, not tool calls. Expand it to see the original notice.

A final launch receipt that confirms a continuing session can show `Started`. A missing exit code alone does not establish that a process is still running. An exit code in the structured result applies only to that call. Expand the row to see the provider's original result.

Recognized exit receipts supply `output` / `wall_time_seconds` / `exit_code`, `chunkId` / `wallTimeSeconds` / `exitCode`, or a matching `tool` with status `exited` and `output` / `durationMs` / `exitCode`.

### Web requests

A single `web_run` call can search the web and images, open pages, follow links and find text on a page. For example, `Browsed the web · 1 search, 1 image search` describes two requested actions, even if the queries match. The Code header counts one web request. **Related activities** and **Same operation** group adjacent web requests. In a flat transcript that includes requests made inside scripts. The activity heading adds up the requested actions, while the call count and failures count whole requests. `at least 1 search` counts the known actions when some requests are missing. If the summary says `other input`, expand the row for details the summary couldn’t interpret.

### Codemode

Pi's native `codemode` and compatible JavaScript `exec` calls show verified tool calls in the transcript by default. Activity captions say `Running code` before results arrive; child counts appear only when available. With **Separate (nested)** and **Call & script output: Show**, a Code card opens like this:

```text
▾ Ran code · 2 reads, 1 command (1.2s)
  ▸ Call
  ▸ Read 2 files
  ▸ Ran npm test (0.4s)
  ▸ Script output
```

Open **Call** to see the renderer's complete call component, which can include source controls and result content. Open an activity to inspect its tool result. Verified child calls use the renderer Pi selects, including both parts of the child card. If that renderer fails, the row can show Pi's generic display of the same request and result, or the available preview or status. Other activities and **Script output** stay in place.

When you reopen a session, Pi's selected call renderer can still show a recorded exec child's request. For example, Tool Views can draw the **requested** diff even when no reply was saved. If a reply was retained, it appears separately as a **Saved preview**.

If Pi omitted the arguments and the script saved its own account of the input, look under **Reported input**. A patch there keeps its line breaks and any truncation markers. It doesn’t tell you which changes were applied.

If an `exec` script sends a child's image to its own output, expand the child to see the linked image with **Call & script output: Hide**. With **Show**, open **Script output** in the Code card or **Script details** in the flat layout. The child points to the image instead of showing a second copy.

**Script output** shows what the invocation supplied, separately from its child renderers. Native Codemode can show verified output items, sections from complete printed numbering, or combined output. Only the recognized native header at the start of the result can be omitted as framing. Compatible saved `exec` calls display their delivered text and images together, including status and informational blocks. To inspect output that Pi spilled to a file, use the path in its notice.

If another extension changes a compatible `exec` result before Pi saves it, **Separate (nested)** shows the saved output once the record is matched to that call.

Script output uses Pi's text and media rendering without a tool-card background or extra vertical padding. Inline child bodies omit only the identified Pi leading separator, preserving renderer spacing and horizontal output padding.

Complete JSON objects and arrays in Script output can be formatted with two-space indentation and inline arrays of scalars. Status and other identified informational blocks keep their text. Formatting is limited to 50 KiB and 2,000 logical lines across the result, both before and after formatting. If either version exceeds a limit or formatting fails, the text stays as supplied; these limits do not truncate output.

Choose **Tools & groups → Tool calls in Codemode → Original** to open the whole selected renderer. If **Call & script output** is set to **Hide** and there are no identifiable child calls, the Code row also opens the selected renderer, so print-only output stays available. A yielded row describes how that invocation returned. In the separate layouts, a matching `wait` shows only the calls and output delivered on that turn. It doesn't repeat earlier calls or count as a new script. If the cell IDs in a saved result disagree, the row keeps its original display and the result can’t fill in an earlier command’s output. Unsupported compound calls keep their ordinary display.

With **Related activities**, adjacent Bash or PowerShell launches, compatible shell-session launches, and single-row Code calls can form a group such as **Ran 2 commands · Ran 1 script**. Each member opens independently. Checking output, sending input and requesting a stop do not count as launches.

Pi can save a call without its arguments. For example, 74 recognized edits still count as 74 edits even if only seven have targets. Losing a result preview doesn’t erase a separately verified request. If it kept five calls to a known shell launcher but only three command strings, the group still says **Ran 5 commands**. In **Activity**, the other two rows say **Ran command** and keep their recorded times. In **Call**, they show the tool name without parentheses. The count includes failed calls, even if the process never started.

A retained Code card counts the child activities it can identify. If the list may be incomplete, it shows the number of `recorded calls`. Only a known empty list says `no tool calls`. A missing list has no count. Child failures are tallied separately from a failure of the Code invocation itself.

In both **Separate** layouts, a command can finish just as the script yields. If a later wait supplies its missing result, the preview appears under the original command. The wait does not count that command again. If the records disagree about the command or its result, the preview stays unavailable until the conflict is resolved.

#### Flat layout

**Separate (flat)** shows verified calls from the script alongside ordinary tools. A Read, a Code invocation with two verified Reads, and another Read can form one four-call group. With **No grouping**, they appear as four separate tool rows.

With **Call & script output** set to **Show**, open **Script details** or **Script failed** after the script's last displayed call. If that call is grouped, expand the group first. Nested scripts show their call path: `call 2.1` is the first call inside the outer script's second call. **Hide** omits these detail rows. Tool failures and retained Code cards still show their own status.

If you switch to **Original** and back, the same calls and script details keep their open or closed state.

A script that yields after two commands and finishes two more during a wait can form one **Ran 4 commands** group. If the provider drops an older result, the recorded command remains visible when Pi has the complete call list. Its details say when the result is unavailable.

A scope that is still running, terminated or cannot be placed from the available evidence keeps its own card. A failed wait also keeps its own card so the failure remains visible. A rebuilt transcript may show fewer flat calls if the saved record does not contain the inner script's result or establish the order of its calls.

See the [Codemode setting](settings.md#codemode) and the [code invocation specification](https://github.com/isty2e/pi-transcript-ui/blob/master/openspec/specs/code-invocation-presentation/spec.md).

### Failures and unavailable counts

Individual failures use the theme's error color; groups keep a separate failure count. A successful call may still have no usable measurement.

A measured zero can display as `0 lines`. An image can display as `(image)`, even with a text caption. A group keeps measurements with the work that produced them.

For an unrecognized tool, the summary can count lines across all returned text blocks. Each block starts on a new line. Wrapping a long line on screen doesn’t add to the count. If any block is unreadable or contains something other than text, the summary omits the count.

On narrow screens, Activity drops measurements first: `Edited config.ts (+4 -2)` can become `Edited config.ts` or just `Edited`. Expand a group to see the individual calls and their available results.

## Tool duration

Completed individual tool summaries show recorded execution time by default, after other metrics and before purpose text:

```text
Read src/config.ts (12 lines) (0.1s)
Ran npm test (exit 0) (2m 5s) — Verify changes
Ran code · 2 reads (1.2s)
```

Time comes from Pi's recorded final `durationMs`, available for top-level calls from Pi 1.1.0. Codemode activities use their observed terminal duration, or their supplied recorded duration when only metadata is available. Missing or unusable values, partial results and older saved calls without timing omit it; they do not imply zero. A recorded zero displays as `0.0s`. There is no separate live clock or fallback to provider receipt text. Shell-session time describes that `exec_command` or `write_stdin` invocation, not the lifetime of the process it may leave running. Groups do not sum member times, which can overlap.

Turn **Summary details → Tool duration** off to hide time on every individual summary, including codemode. The whole timing token is omitted if it cannot fit within the row's fixed content and width limit. The setting does not suppress timing supplied by the original expanded renderer. See the [setting](settings.md#tool-duration).

## Command previews

In **Compact** mode, long or multiline Bash commands and recognized zsh requests can keep several command names and separators visible instead of spending all the space on the first command's arguments. Simple newline-separated commands use `↵`; newlines after `&&`, `||` or `|` retain that operator, and backslash-newline continuations outside single quotes do not create another command.

For example, three lines containing `set -euo pipefail`, `npm test` and `git diff --check` can appear as:

```text
Ran set -euo pipefail ↵ npm test ↵ git diff --check
```

When space is tight, Compact gives priority to the first command after setup and to the last command, if it can identify the end of the sequence. It keeps short arguments that identify the first command, such as `-m pytest`. For commands like `cd`, `trap` and `source`, it makes room for later command names before showing the directory, handler or script. For instance, `source ./build.sh && npm test` can appear as `source && npm test`.

For example, if three setup lines precede `python -m pytest -q; sed -n 1,20p tests/conftest.py; rg -n fixtures tests | head -20`, a narrow preview can show:

```text
Ran [+3] ↵ python -m pytest…; [+2] | head
```

Here `[+3]` stands for the setup lines and `[+2]` for `sed` and `rg`. As the preview widens, Compact shows more of the commands and their arguments before restoring the setup lines.

Setup includes assignments, `export` commands that assign values, and option changes such as `set -e`. Compact keeps assignments on either side of `&&`, `||` or `|` out of groups. Command substitutions also break a group. When two assignments share a command, you can see both substitutions, as in `A=$(…) B=$(…)`.

| Marker | Meaning |
| --- | --- |
| `↵` | A newline separating outer commands |
| `…/name` | A slash-shaped argument was shortened |
| `[env]` | One or more assignments in a command. Compact keeps short assignments such as `CI=1` and `A=123` because `[env]` would save no space. |
| `[env×N]` | N consecutive simple assignments or assignment-only exports, counted by command and separated by newlines or semicolons |
| `$(…)` | Command-substitution contents were omitted |
| `${…}` | A named parameter expansion was abbreviated |
| `cat […]` | A confirmed heredoc was omitted, or the command has an unsupported remainder |
| `if […]`, `for […]`, `while […]`, `until […]` | Compact omitted the block, or the rest of the command if it could not identify the end of the block |
| `{ […] }` | A group of commands was abbreviated |
| `[+N]` | N known outer commands or blocks were omitted here |
| `[more]` | More syntax was omitted, but the full omitted command count is unknown |
| `…` | Text was clipped to fit |

Slash-shaped arguments can be shortened even when they are not filesystem paths. A preview shows requested syntax, not which branches actually executed. It is not a copyable replacement command. Neither mode is secret redaction; sensitive argument values may remain visible.

Compact uses Pi's syntax colors for Bash and zsh. The theme's operator color marks `;`, `&&`, `||`, `|` and `↵` between commands. In `echo 'a | b' | head`, the first pipe keeps the string color and the second takes the operator color. Omission markers such as `[+2]` and `…` use the muted color. Error highlighting takes precedence.

Text that Compact can't match to the original command stays plain. Very long commands, control characters or unsupported highlighting output can leave the whole preview uncolored. Raw and PowerShell previews never use shell syntax colors.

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

Compact can show a single-line command in full when it fits, including the body of a loop or conditional.

When shortening a command, Compact counts each brace group, conditional (`if`) or loop (`for`, `while`, `until`) as one block if it can identify the end. Braces inside an argument such as `src/{lib,bin}` stay part of the word. Compact does not expand it.

For example:

```bash
for item in *.log; do wc -l "$item"; done | sort -n
git status
```

With enough space, the preview keeps both the pipeline and the command after it:

```text
Ran for […] | sort -n ↵ git status
```

If Compact cannot confirm where a block ends, for example in an arithmetic `for ((…))` loop, it can show the confirmed prefix without counting the rest. See the [command preview specification](https://github.com/isty2e/pi-transcript-ui/blob/master/openspec/specs/command-previews/spec.md) for the supported syntax.

Choose **Raw** in [command preview settings](settings.md#command-preview) to show the first line without compact transformations. PowerShell uses first-line previews in either mode.
