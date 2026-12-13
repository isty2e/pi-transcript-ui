# Compaction presentation

## Purpose

Make recorded checkpoints easy to recognize and inspect without changing compaction, its billing, or continuation of the session.

## Requirements

### Requirement: Preserve checkpoint details and ordering

A supported checkpoint SHALL have a compact header that follows the configured block spacing. Expansion SHALL preserve the original summary, native billing and recognized linked details. Unknown or unlinked entries SHALL remain visible in place. Recorded pre-compaction context size SHALL NOT be presented as billed tokens, a reduction or an after-count. An unsupported compaction source or host attachment SHALL keep the native checkpoint and its controls.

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

The extension SHALL recognize `codex-native-compaction-display` custom entries with text content and an explicit `compactionEntryId`. An entry with no kind is an explanation; the kind `usage` denotes a usage notice, distinct from Pi billing. Both kinds SHALL link only to the matching checkpoint in the same session. Provider and API metadata SHALL NOT affect this link or placement.

#### Scenario: Linked notices lack provider route information

- **WHEN** an explanation and a usage notice explicitly link to a supported checkpoint without recognized route metadata
- **THEN** expansion shows each through the full component returned by Pi's selected renderer
- **AND** the notices do not also appear at their original positions

#### Scenario: A notice cannot be placed in its checkpoint

- **WHEN** a notice cannot be linked, its renderer cannot supply the embedded body, or its original display position cannot be replaced
- **THEN** its native presentation remains in place instead of adding another copy under the checkpoint

### Requirement: Warn only for an incompatible known active route

The extension SHALL condition the checkpoint reuse warning on an active provider-native checkpoint with no portable summary and a known provider/API mismatch against the current model. Historical checkpoints, portable summaries and unknown route facts SHALL NOT trigger the warning. Model differences within the same declared provider/API SHALL NOT be sufficient. This warning SHALL NOT change compaction behavior or assert authentication, validation or replay readiness.

#### Scenario: The user changes model

- **WHEN** the active checkpoint has no portable summary and its known provider/API differs from the current route
- **THEN** the header can warn about reuse, without attempting to replay or change the checkpoint
