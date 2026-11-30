# Compaction presentation

## Purpose

Make recorded checkpoints easy to recognize and inspect without changing compaction, its billing, or continuation of the session.

## Requirements

### Requirement: Preserve checkpoint details and ordering

A supported checkpoint SHALL have a compact header separated from preceding activity by a blank line. Expansion SHALL preserve the original summary, native billing and recognized linked details. Unknown or unlinked entries SHALL remain visible in place. Recorded pre-compaction context size SHALL NOT be presented as billed tokens, a reduction or an after-count. An unsupported compaction source SHALL stay native.

#### Scenario: Some extension entries are not linked

- **WHEN** a checkpoint appears near a recognized linked entry and an unrelated notice
- **THEN** opening the checkpoint shows its related detail without removing or moving the notice

### Requirement: Disclose checkpoints outside tool grouping

Checkpoints SHALL NOT be counted as tool calls, grouped with tools or included in the tool keyboard navigator. Pi's native bulk output toggle SHALL apply to supported checkpoint details. Where mouse disclosure is supported, the checkpoint SHALL have an independent header target.

#### Scenario: Inspect several checkpoints

- **WHEN** Pi's native control expands all output
- **THEN** checkpoint details expand without creating tool-navigation members

### Requirement: Warn only for an incompatible known active route

The extension SHALL condition the checkpoint reuse warning on an active provider-native checkpoint with no portable summary and a known provider/API mismatch against the current model. Historical checkpoints, portable summaries and unknown route facts SHALL NOT trigger the warning. Model differences within the same declared provider/API SHALL NOT be sufficient. This warning SHALL NOT change compaction behavior or assert authentication, validation or replay readiness.

#### Scenario: The user changes model

- **WHEN** the active checkpoint has no portable summary and its known provider/API differs from the current route
- **THEN** the header can warn about reuse, without attempting to replay or change the checkpoint
