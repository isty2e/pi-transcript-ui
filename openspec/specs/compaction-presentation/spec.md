# Compaction presentation

## Purpose

Make recorded checkpoints easy to recognize and inspect without changing compaction, its billing, or continuation of the session.

## Requirements

### Requirement: Preserve checkpoint details and ordering

A supported checkpoint SHALL have a compact header that follows the configured block spacing. Expansion SHALL use the current recorded summary without modifying it and preserve native billing and recognized linked details. Unknown or unlinked entries SHALL remain visible in place. Recorded pre-compaction context size SHALL NOT be presented as billed tokens, a reduction or an after-count. An unsupported compaction source or host attachment SHALL keep the native checkpoint and its controls.

#### Scenario: Expand a checkpoint with Pi’s Markdown settings

- **WHEN** the user expands a supported checkpoint
- **THEN** the extension SHALL apply Pi’s selected Markdown transformations in order to the summary alone, with the available body width, non-streaming summary context and only the message metadata Pi supplies
- **AND** each string replaces the displayed text, including an empty string; a throw or non-string leaves the last text in effect for the next transformation
- **AND** on hosts without summary transformations the recorded summary is displayed as Markdown

#### Scenario: Transform an expanded checkpoint

- **WHEN** a summary transformation changes the text, the next one fails and another uses the available width
- **THEN** the last transformation receives the changed text and the width available to the summary
- **AND** resizing the body or changing Pi’s output padding updates the displayed result without transforming the heading, billing or linked notices

#### Scenario: A transformation hides the live summary

- **WHEN** Pi provides no persisted message metadata for a live checkpoint and the last transformation returns an empty string
- **THEN** the extension does not supply a message ID or timestamp from a later lookup or display the untransformed summary instead
- **AND** the recorded summary is unchanged and the other details remain available

#### Scenario: Some extension entries are not linked

- **WHEN** a checkpoint appears near a recognized linked entry and an unrelated notice
- **THEN** opening the checkpoint shows its related detail without removing or moving the notice

#### Scenario: Adjust block spacing before a checkpoint

- **WHEN** a checkpoint follows earlier activity
- **THEN** Normal spacing adds a blank line before its header and Compact spacing omits that line
- **AND** the setting does not remove lines inside the expanded checkpoint

### Requirement: Disclose checkpoints outside tool grouping

Checkpoints SHALL NOT be counted as tool calls or grouped with tools. The current tool keyboard navigator visits tool activity and does not visit checkpoints. Pi's native bulk output toggle SHALL apply to supported checkpoint details. Where mouse disclosure is supported, the checkpoint SHALL have an independent header target.

#### Scenario: Inspect several checkpoints

- **WHEN** Pi's native control expands all output
- **THEN** checkpoint details expand without creating tool-navigation members

### Requirement: Place linked checkpoint notices with their checkpoint

For a `codex-native-compaction-display` custom entry with text content, the extension SHALL link only to the same session’s checkpoint named by its explicit `compactionEntryId`, regardless of provider or API. An omitted kind means an explanation; `usage` is separate from Pi billing. The extension SHALL use Pi’s expanded context, retry a refusal on opening, bulk assignment, a change in supported padding or invalidation, and restore Pi’s current expansion, theme and supported padding on return.

#### Scenario: Linked notices lack provider route information

- **WHEN** an explanation and a usage notice explicitly link to a supported checkpoint without recognized route metadata
- **THEN** expansion shows each through the full component returned by Pi's selected renderer
- **AND** the notices do not also appear at their original positions

#### Scenario: A notice cannot be placed in its checkpoint

- **WHEN** a notice cannot be linked, its renderer cannot supply the embedded body, or its original display position cannot be replaced
- **THEN** its native presentation remains in place instead of adding another copy under the checkpoint

#### Scenario: An expanded renderer needs Pi’s key hints

- **WHEN** a linked explanation uses the key helpers Pi supplies to its renderer
- **THEN** the folded checkpoint hides the explanation and opening it shows the full explanation with the same hints as Pi

#### Scenario: A linked renderer stops supplying its body

- **WHEN** all output is expanded and a refresh of a linked detail fails
- **THEN** Pi handles the notice in its original position, showing its error on a throw or no body on an empty response, without substituting the folded line
- **AND** the checkpoint keeps its summary and any billing details

#### Scenario: The renderer recovers without a change to the link

- **WHEN** the same renderer can supply the body again and the user opens the checkpoint, Pi assigns expansion to all output, the padding changes or Pi invalidates the display
- **THEN** the detail rejoins its checkpoint on the next placement check and no longer appears separately
- **AND** measuring or repainting an unchanged refusal does not trigger repeated placement attempts

#### Scenario: Pi resumes drawing a previously hidden notice

- **WHEN** the theme or output padding changes while the notice is embedded and the link ends or Transcript UI detaches
- **THEN** the first native draw uses the current display settings even if the renderer reuses a cached body

#### Scenario: A restored notice cannot redraw

- **WHEN** Transcript UI restores the native slots and one notice fails to apply a display setting or refresh its body
- **THEN** the other originals still receive their display updates
- **AND** if all slots and hooks are restored, the redraw failure alone neither retains ownership nor produces an incomplete cleanup warning

### Requirement: Warn only for an incompatible known active route

The extension SHALL condition the checkpoint reuse warning on an active provider-native checkpoint with no portable summary and a known provider/API mismatch against the current model. Historical checkpoints, portable summaries and unknown route facts SHALL NOT trigger the warning. Model differences within the same declared provider/API SHALL NOT be sufficient. This warning SHALL NOT change compaction behavior or assert authentication, validation or replay readiness.

#### Scenario: The user changes model

- **WHEN** the active checkpoint has no portable summary and its known provider/API differs from the current route
- **THEN** the header can warn about reuse, without attempting to replay or change the checkpoint
