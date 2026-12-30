# Compatibility and troubleshooting

[Back to README](../README.md)

pi-transcript-ui presents messages, tool activity and compaction checkpoints in interactive Pi sessions. Compatibility outside the tested surfaces below, including arbitrary combinations of UI extensions, is not assured.

## Tested hosts

| Pi host | Current test coverage |
| --- | --- |
| 1.7.0 | Primary suite: message appearance, summaries, intent transport and persistence, native components, grouping, navigation, native fullscreen input and compaction |
| 1.1.0 | Shared UI, session and compaction tests, structured prompts and native codemode execution |
| 0.85.1 | Shared UI, session and compaction tests and legacy string prompts; no native codemode |

All three Pi suites test reading position when you change profiles, toggle tool output or switch display modes.

Before publishing to npm, CI runs the stock Pi suites and checks Pi-Bolt 1.4.9 in a memory terminal. The saved-session test loads the extension from the npm tarball and checks grouping, checkpoints, tool navigation and expanded output in regular and fullscreen modes.

To run the Pi-Bolt tests locally, set `PI_TRANSCRIPT_UI_TEST_BOLT` to the absolute path of the Pi-Bolt executable and run `npm test`. The tests also cover appearance, reply and tool compaction, image rendering, Codemode renderer dispatch and [display mode changes](#pi-bolt).

The SDK-based suites use matching versions of their Pi runtime dependencies, including core, AI and TUI, plus codemode and MCP where present. Vitest isolates test execution and binds this extension to the selected SDK/TUI. Compatibility hosts share a focused set of grouping, navigation, fullscreen input, transcript search and session/prompt checks. Unit, parser, detailed formatting and publication-workflow tests run only on the primary host.

Test admission follows release capabilities: structured prompt sections from 0.86.0, native codemode from 0.99.0, recorded tool duration from 1.1.0, trigger-object prompt hooks from 1.2.0 and Markdown transformations for summaries from 1.5.1. Only the representative hosts listed above are exercised. These tests do not establish complete interactive terminal sessions or compatibility with every release in those ranges.

[Codemode coverage](usage.md#codemode) includes real sandbox execution, partial updates, saved results and native expanded-body rendering. Separate layouts additionally use the primary host's native components and renderer dispatch, with terminal-only body association, original-parent fallback and native fullscreen disclosure. The extension does not add codemode to older hosts.

[Shell-session summaries](usage.md#shell-sessions) use provider-shaped requests and receipts with real native tool components. These tests do not execute the external providers or run the presentation extension through Pi's extension loader.

[Compaction checks](usage.md#compaction) use the product extension with real native-mode construction and session services for tool-free source rendering, reload, new/fork/resume, original records, billing, producer-shaped details and disclosure. They also cover shared Codemode discovery where available and steady rendering without full-history or command-registry queries. These memory-terminal tests do not establish complete terminal startup or compatibility with every compaction extension.

## Reading position

If you scroll up in fullscreen, Transcript UI keeps the first passage it can still identify as close as possible to the same screen row when you switch profiles, change spacing or press **Ctrl+O**. Reaching the bottom because the text now takes up less space doesn't turn on automatic scrolling. Jump to the latest message to follow new output again.

Regular mode prints the whole transcript. Your terminal controls its scrollback. When you return to fullscreen in the same transcript, Transcript UI uses the place you left in fullscreen. If the text wraps differently, the exact words on that line can change.

## Transcript search

In native fullscreen mode, use Pi’s usual search controls. Search covers the rendered transcript, including rows above and below the screen. Expand a collapsed tool before searching its hidden output. Changing the window width or folding a tool can change the results.

Before accelerating a search, Transcript UI checks how Pi or Pi-Bolt finds, selects and highlights matches on a short sample. If the checks pass, Transcript UI finds all matches in the rendered transcript and calculates highlight positions as Pi needs them. Pi still selects the result and scrolls to it. If the checks fail, Pi handles the entire search.

Opening search or jumping to an earlier question can still require Pi-Bolt to lay out the entire transcript.

In regular mode, use your terminal’s search to find text in its scrollback.

## Pi-Bolt

Regular and fullscreen modes both support compact tool rows, groups, tool navigation, message styling and checkpoints. Switching modes keeps the same transcript controls.

When you reopen a session in fullscreen, Pi-Bolt can wait to load earlier questions and replies until you scroll to them. Transcript UI keeps tool cards in memory so groups and tool navigation include calls outside the visible area. If the host cannot preserve that order while loading messages on demand, Transcript UI reads the full transcript.

In fullscreen, Pi-Bolt can keep earlier messages unloaded when you change tool settings, such as whether to show execution times. Transcript UI can also reuse message heights when you change spacing. If a profile changes how text wraps, it can start with the passage on screen and measure other messages as you scroll. If you jump to the latest message and scroll back up with the same layout, it can reuse those measurements.

A layout change can still load the whole transcript if Transcript UI cannot identify the passage or verify the measurements.

When Pi-Bolt compacts the transcript, open outputs stay open, folded groups stay folded, and the navigator keeps the same tool selected. In **Original**, Transcript UI keeps Code cards in memory if needed to preserve child results, Script output details or your choice of open sections.

A click follows the header you pressed. Transcript UI cancels the click if you switch Code layouts or if a different call or Script output section replaces the one you pressed.

On macOS (`darwin-arm64-jit`), the 0.9.0 tests covered opening a saved transcript in fullscreen, changing spacing while scrolled up and switching modes on Pi-Bolt 1.7.3 (Pi 1.11.0). Earlier test runs covered Pi-Bolt 1.4.0 (Pi 1.7.0), 1.4.1 (Pi 1.9.0), 1.4.9 and 1.5.0 (both Pi 1.10.0).

## PiG

PiG 0.4.1 and 0.5.3 draw the transcript in Go, outside the Pi UI that this extension can access. You’ll see a one-time notice and keep PiG’s original tool cards and Ctrl+O behavior. In both regular and fullscreen modes, PiG handles navigation and any search it offers. Changing display settings won’t enable compact rows, adjacent-call groups or codemode item/output controls on these hosts.

See the [native fallback specification](https://github.com/isty2e/pi-transcript-ui/blob/master/openspec/specs/transcript-presentation/spec.md#requirement-keep-unsupported-surfaces-native) for the behavior during failed attachment.

## Input support

| Pi mode | Individual tool and group disclosure |
| --- | --- |
| Regular | Keyboard |
| Native fullscreen | Mouse and keyboard |

Disclosure integration with `pi-alternative-compositor` is no longer supported. If you use it, disable it before starting Pi in native fullscreen:

```sh
pi --tui-mode fullscreen
```

Mouse behavior can also depend on the terminal. These modes do not establish support for every terminal, input device or extension combination.

## Tool and provider support

Built-in, custom and MCP tools can receive compact summaries. If a saved call has no tool declaration, Transcript UI assumes the standard inputs for familiar tools such as `read` and `apply_patch`. A recorded declaration takes precedence, even if the name matches a built-in tool. See [using summaries](usage.md#counts-and-status) for examples, [tool summaries](https://github.com/isty2e/pi-transcript-ui/blob/master/openspec/specs/tool-summaries/spec.md) for recognized requests and result measurements, and [code invocation presentation](https://github.com/isty2e/pi-transcript-ui/blob/master/openspec/specs/code-invocation-presentation/spec.md) for rules on nested tool rendering.

Pi Transcript UI and renderer extensions such as Tool Views can be used separately. Expanding a verified tool call keeps the body and controls of the renderer Pi selects. A recorded exec child can use the selected renderer for its request and show the saved reply separately. If a Code renderer includes results in its Call component, separate Call and Script output can repeat that content. Choose **Tools & groups → Tool calls in Codemode → Original** to see the whole renderer as one card.

A component whose structure cannot be safely adapted stays native; other compatible rows still work. This is separate from Pi selecting a renderer for a tool body. Transcript UI does not repair arbitrary overrides of the live transcript.

If your extension changes a tool result or assistant reply, invalidate the affected card or reply and request a redraw. Transcript UI uses Pi’s updates to refresh summaries and groups. Opening a group or pressing **Ctrl+O** changes what’s visible; it doesn’t reload the session. If you edited stored records directly, reload the session.

The tested host list does not guarantee compatibility with arbitrary renderer or compaction overrides, image environments or very large session histories.

When another renderer combines tool calls into its own transcript component, that component keeps its rendering and controls. Transcript UI does not add the enclosed calls to its groups or navigator.

If an extension replaces Pi's assistant response renderer, calls on either side of an empty response may group differently depending on which extension loads first.

## Intent prompt composition

Intent still depends on provider and tool support, and the model can leave it out. Another extension's complete prompt override can also leave out purpose guidance. See the [intent specification](https://github.com/isty2e/pi-transcript-ui/blob/master/openspec/specs/tool-intent/spec.md) for schema eligibility, structured prompt composition and legacy behavior, and [tested hosts](#tested-hosts) for the releases exercised.

## Troubleshooting

### The commands are missing

Run `pi list` in a terminal to check installation, and use `pi config` to check that the extension is enabled. Then restart Pi or run `/reload`. `/transcript-ui` shows command help and the loaded extension version.

If you installed a local checkout, make sure the directory still exists at the installed path. See [installation](../README.md#install).

### Clicking a row does nothing

In regular mode, use `/transcript-ui tools`. For mouse disclosure, use [native fullscreen](#input-support).

Pi-Bolt can compact an older row to save memory. The first click still works if Transcript UI can identify the original tool fold control or **Thinking** label at that spot. If the row was already compacted when Transcript UI first saw it, the first click restores the content. Click again once the control appears.

A custom renderer that arranges its own buttons needs to handle mouse input itself. Transcript UI won't guess which button you pressed or toggle the surrounding card instead.

### Commands or counts are cut off

The total row width includes markers, labels, status, counts and purpose text. A narrower terminal reduces it further. Command and intent widths are ceilings, not guaranteed space. See [width settings](settings.md#widths), or expand the tool for its original content.

Switching to Raw stops compact transformations; it does not remove width limits.

### A count or purpose is missing

Purpose text is optional. Result counts require usable evidence from a finished call; an image, incomplete output or unsupported tool may have no count. Patch counts labeled `requested` describe the input and may appear before execution finishes. Missing counts do not mean zero. See [counts and status](usage.md#counts-and-status).

### An expanded result differs from its summary

On Pi 1.7.0, an extension can replace a result in `message_end` after Pi has updated the tool card. The summary and group use the saved result. For example, an edit can show `+3` while the expanded diff still shows two added lines. Closing and reopening the card doesn’t reload that diff. Reopening the session does. Extensions that need to change the displayed result can do so earlier, in `tool_result`.

### Settings cannot be loaded or saved

Invalid files are reported and left untouched. Correct the JSON or values using the [settings reference](settings.md), then run `/reload`.

If the file changed while the dialog was open, reopen the dialog and make the edit again. Avoid changing the same file from multiple sessions or editors at once. Check that the settings directory is writable if saving reports a filesystem error.

### Cleanup is incomplete

`transcript-ui cleanup incomplete` means presentation state could not be fully restored, not that a tool failed. The extension disables that projection and continues other cleanup and Pi's original operations. It restores only its own changes and leaves later replacements in place. A failed redraw alone is not incomplete cleanup. If presentation remains unexpected, restart Pi.
