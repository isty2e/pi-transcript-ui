# Settings reference

[Back to README](../README.md)

Run `/transcript-ui settings` inside Pi and choose a category:

- **Grouping** — Exploration, Mutation and Standalone tool lists.
- **Intent** — Purpose text, language and generation length.
- **Display** — Codemode presentation, tool duration, command preview mode and summary widths.

Changes stay in one draft as you move between categories. Choose **Back** or press Escape inside a category to return to the main settings menu. Cancelling an individual field editor or chooser returns to its category without changing that option.

At the main settings menu, **Save** saves and applies all draft changes immediately. **Cancel** or Escape discards the entire draft.

## Grouping

Enter one exact tool name per line, not the displayed label: for example, `read`, not `Read`. Custom and MCP tools use the names supplied by their extensions or servers. A name cannot appear in more than one list.

| Menu option | JSON key | Default |
| --- | --- | --- |
| Exploration tools | `grouping.exploration` | `read`, `grep`, `find`, `ls` |
| Mutation tools | `grouping.mutation` | `edit`, `write` |
| Standalone tools — exclude auto-grouping | `grouping.standalone` | Empty |

Compatible custom file-writing and editing tools can group automatically, even if their names are not listed. To keep one separate, remove it from any explicit grouping list and add it to **Standalone tools — exclude auto-grouping**.

Removing a built-in tool from its default list disables its grouping. Saved list choices take precedence over automatic grouping. Bash and PowerShell normally stay separate unless explicitly grouped or recognized as file-mutation tools.

The lists decide which calls group together, not what each call did. For example, two reads in the Mutation list still show a Read summary. Groups without a shared recognized operation use general labels such as “Exploration … calls” or “Mutation … calls”.

## Intent

Intent is the optional purpose text at the end of a summary.

When Pi Transcript UI cannot extend a tool's parameter schema with a purpose field, it leaves that schema unchanged without warning.

| Menu option | JSON key | Default | Values |
| --- | --- | --- | --- |
| Intent | `intent.enabled` | On (`true`) | On / Off |
| Intent language | `intent.language` | `auto` | `auto`, `en`, `zh-CN` |
| Intent generation length | `intent.maxLength` | 48 | Integer, clamped to 16–256 Unicode code points |

Turning intent off stops requesting purpose text and hides it in summaries. It does not delete saved session history. See [intent prompt composition](compatibility.md#intent-prompt-composition) for interaction with other extensions' prompt changes.

`auto` asks for the user's language; `en` asks for English and `zh-CN` for Simplified Chinese. These settings guide the model; they do not require every call to include a purpose or translate previously saved text.

Generation length and display width are different limits. Generation length counts Unicode code points; display width counts terminal columns. For example, many CJK characters occupy two columns. Display clipping does not change the tool's arguments or output.

## Widths

| Menu option | JSON key | Default | Values |
| --- | --- | --- | --- |
| Total row width | `display.rowMaxWidth` | 120 | Integer, 1–4096 terminal columns |
| Command display width | `display.commandMaxWidth` | 120 | Integer, 1–4096 terminal columns |
| Intent display width | `display.intentMaxWidth` | 48 | Integer, 1–4096 terminal columns |

**Total row width** caps the whole tool summary, including indentation, the expansion marker, description, status, counts and purpose. The viewport can impose a smaller limit. Expanded output is not subject to this summary cap.

Command and intent widths are additional ceilings, not reserved allocations. Space is shared: short or absent purpose text leaves more room for the description. Increasing command width alone may have no effect if the total row or terminal is already the limiting factor.

To show longer commands, increase the total row and command limits as needed, widen the terminal, or reduce the intent display limit. Purpose text remains at the end of the row.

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

**Compact** shortens supported Bash syntax and recognized zsh requests to keep command names and separators visible. See the [preview rules and markers](usage.md#command-previews).

**Raw** shows the original first line within the same width limits, without compact structure, path, environment or substitution transformations. `[…]` marks omitted lines containing non-whitespace source; trailing blank or whitespace-only lines do not add the marker. CRLF separators are not shown; tabs and literal carriage returns are normalized for display. Raw does not mean unbounded or byte-for-byte output. See the [preview details](usage.md#command-previews).

PowerShell uses the raw first-line form in either mode. Neither mode changes execution or expanded output.

## Codemode

| Menu option | JSON key | Default | Values |
| --- | --- | --- | --- |
| Codemode | `display.codemode` | Independent items (indented) (`"items"`) | Independent items (indented) (`"items"`) / Independent items (flat) (`"flat"`) / Original (`"native"`) |

Both independent-item modes apply to native Codemode and compatible saved JavaScript `exec` calls. The execution row folds the whole container. Call, recorded activities and Script output have independent controls inside it; folding the parent preserves their expansion state. Indented mode places these headings two columns below the execution row; local group members keep their additional indentation. Flat mode removes that codemode level, not ordinary grouping indentation. Expanded bodies receive no extra hierarchy inset in either mode; native padding, source indentation and Script output's [JSON structural formatting](usage.md#codemode) remain.

Native Codemode Script output uses verified output items when available, otherwise complete printed numbered sections or the combined native output. Compatible `exec` deliveries keep their output together. Neither presentation needs a separate setting. Output members keep their additional heading indentation in flat mode, like ordinary group members; their bodies remain full width. Native expand-all and the current output-expansion default apply to these members as well.

Original keeps the aggregate parent and the active renderer's original body; it does not force Pi's built-in renderer. None of these choices sets a code-visibility default or changes execution. See [activity/body availability and fallback](usage.md#codemode).

Saved mode changes apply immediately. Existing source-renderer state is retained while its actual parent component survives; missing child results are not recovered by switching modes. Standalone grouping exclusions do not select Original mode. Releases without codemode presentation settings reject the JSON key; remove it when reverting to those releases. Readers with only the original two choices reject `"flat"`; select `"items"` or `"native"` before reverting to one of them.

## Settings file

You do not need to edit JSON to use the settings menu. For manual editing, the default file is:

```text
~/.pi/agent/extensions/pi-transcript-ui/settings.json
```

If you configure a different Pi agent directory, the `extensions/pi-transcript-ui/settings.json` suffix is relative to that directory. Set `PI_TRANSCRIPT_UI_SETTINGS` before starting Pi to override the complete file path.

The file is created only when you save. After editing it outside Pi, run `/reload` to apply the changes.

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
    "rowMaxWidth": 120,
    "commandMaxWidth": 120,
    "intentMaxWidth": 48,
    "commandPreview": "compact",
    "toolDuration": true,
    "codemode": "items"
  }
}
```

Unknown keys and invalid values are reported rather than silently discarded. The generation-length integer is the exception to range rejection: it is clamped to 16–256. Each tool list supports up to 4,096 names, each at most 512 UTF-16 code units; names must be nonblank and contain no control characters. The file must not exceed 1 MiB.

Older version-1 files may omit `display`, individual display fields or `grouping.standalone`. Missing values receive defaults without rewriting the file. Explicitly saved values are preserved within the supported ranges. If an older file lacks standalone exclusions, add any custom tools you want to keep separate; past removals from positive grouping lists cannot establish those exclusions.

Loading or cancelling does not write the file. Saving checks whether the file changed since the dialog opened and refuses an observed conflict; reopen the dialog before retrying. This is not a lock against simultaneous writers, so avoid editing the same settings file concurrently.
