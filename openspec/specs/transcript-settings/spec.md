# Transcript settings

## Purpose

Let users control summaries, grouping and intent in Pi or in a versioned settings file without silently changing their configuration.

## Requirements

### Requirement: Resolve and validate versioned settings

The extension SHALL use PI_TRANSCRIPT_UI_SETTINGS when set, otherwise extensions/pi-transcript-ui/settings.json under Pi's agent directory. A missing file SHALL use defaults without writing a file. Version 1 SHALL require grouping.exploration, grouping.mutation and the intent object. Omitted display options and grouping.standalone SHALL receive defaults without rewriting the file. Unknown keys, invalid values and files over 1 MiB SHALL be reported rather than silently discarded or rewritten.

#### Scenario: Read an older version-1 file

- **WHEN** a valid file omits the display object and standalone list
- **THEN** defaults fill those settings in use without changing the file

### Requirement: Validate exact-name grouping lists

The exploration, mutation and standalone lists SHALL match exact tool names. Each list SHALL allow at most 4,096 nonblank names without control characters, each at most 512 UTF-16 code units. Within a list a repeat means the same tool; a name in more than one list SHALL be rejected. Exploration SHALL default to read, grep, find and ls; mutation to edit and write; standalone to empty.

#### Scenario: A name appears in two lists

- **WHEN** a configuration specifies the same tool in mutation and standalone
- **THEN** it is rejected instead of resolving an unintended priority

### Requirement: Use the supported display and intent options

Intent SHALL default to enabled, auto and 48 Unicode code points; en and zh-CN are also supported. Generation length SHALL accept integers and clamp to 16–256. The row, command and intent widths SHALL be 1–4,096 terminal columns with defaults of 120, 120 and 48. Duration SHALL default on. Command preview SHALL support compact (default) and raw. Codemode SHALL support items (default), flat and native (Original).

#### Scenario: An option exceeds its upper bound

- **WHEN** the generation length exceeds 256
- **THEN** guidance uses 256, whereas an out-of-range summary width is rejected

### Requirement: Apply changes only on successful Save

Save SHALL validate and persist the draft before applying it immediately without reload. Failed saves before replacement SHALL keep running settings unchanged and report the failure. Save SHALL refuse a detected file change since the dialog opened without claiming a lock against simultaneous writers. Closing the main menu without Save SHALL discard the draft.

#### Scenario: Move between categories without saving

- **WHEN** the user presses Back or Escape in a category or cancels a field editor
- **THEN** no file is written, the shared draft stays open, and cancelling a field leaves it unchanged

#### Scenario: Settings have changed on disk

- **WHEN** Save detects a change since the editor was opened
- **THEN** the editor does not overwrite it and directs the user to reopen the dialog
