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

### Requirement: Accept optional grouping styles and rules

Version 1 SHALL accept grouping.style as related (default), same-operation, rules-only, or none. grouping.rules SHALL be an ordered array of rules, each with a matchAny object. Each object SHALL list exact tools, recognized operations, or both, with at least one entry. A rule SHALL NOT require a name or ID.

#### Scenario: Name and operation alternatives

- **WHEN** a rule lists write as a tool and file-change as an operation
- **THEN** either match qualifies and matching both does not duplicate the call

#### Scenario: Invalid rule

- **WHEN** a rule has no match entries, an unknown property, or an unsupported operation
- **THEN** the configuration is rejected rather than dropping or broadening the rule

### Requirement: Validate operation selectors and exact names

Rules SHALL accept read, search, list, file-change, write, edit, and patch as operation selectors. Tool names in a rule SHALL use the same bounds and exact comparison as the existing lists. Repeated entries within one rule SHALL have no effect. Rules SHALL be allowed to overlap each other and the existing lists.

#### Scenario: A rule overlaps an exclusion

- **WHEN** a rule names a tool also listed in standalone
- **THEN** the rule is valid and remains saved, but the call stays separate

### Requirement: Preserve legacy settings on load and save

An omitted style SHALL use related, and omitted rules SHALL mean no explicit rules. Save SHALL omit the default style and empty rules and preserve configured rules in order, irrespective of the selected style. A valid old file SHALL load without rewriting it or changing its grouping choices.

#### Scenario: Save an unrelated option on an existing file

- **WHEN** a user saves an Intent edit with the default style and no explicit rules
- **THEN** the saved file contains neither new grouping key

#### Scenario: Keep rules while grouping is disabled

- **WHEN** a user saves style none with valid rules
- **THEN** the rules remain in order in the file and do not apply

#### Scenario: Keep an empty rules-only configuration

- **WHEN** a user saves style rules-only with an empty rules array
- **THEN** the style persists and no tools are grouped

### Requirement: Edit grouping style and ordered rules in Pi

The Grouping menu SHALL expose Style and Rules alongside the existing tool lists. Rules SHALL be listed in first-match order and support adding, editing, moving and deleting. The menu SHALL indicate inactive rules or lists without clearing them. A rule editor SHALL show its heading preview, Match any entries and a separate heading action.

#### Scenario: A style disables part of the policy

- **WHEN** the user chooses Rules only or No grouping
- **THEN** the editor shows what is inactive and keeps the rule and tool-list drafts

#### Scenario: Change rule precedence

- **WHEN** the user moves an overlapping rule above another and saves
- **THEN** the new order takes effect immediately and is shown when the settings are reopened

### Requirement: Isolate tentative rule edits

Done SHALL validate a tentative rule and replace its entry in the settings draft; Escape SHALL discard the tentative rule. Reordering and deletion SHALL modify only the draft. Only the main Save SHALL persist and apply the draft.

#### Scenario: Abandon an edit or the entire draft

- **WHEN** a rule edit is cancelled, or a user cancels the main settings after accepting rule edits
- **THEN** the abandoned rule edit does not reach the draft, and the abandoned settings draft does not reach the file or runtime

### Requirement: Store optional rule heading wording

A rule MAY include heading with inProgress and completed overrides. Each supplied override SHALL be a nonblank single line of at most 48 Unicode code points after trimming, without control characters. Omitted phases SHALL be Auto. Saving SHALL omit a heading without overrides.

#### Scenario: Reset a phase

- **WHEN** a user chooses Use default for one phase and saves
- **THEN** that phase's field is omitted without changing any other phase or selector

#### Scenario: Cancel a text edit

- **WHEN** the text editor is cancelled or receives no nonblank text
- **THEN** it does not change the current phase wording

### Requirement: Use the supported display and intent options

Intent SHALL default to enabled, auto and 48 Unicode code points; en and zh-CN are also supported. Generation length SHALL accept integers and clamp to 16–256. The row, command and intent widths SHALL be 1–4,096 terminal columns with defaults of 120, 120 and 48. Duration SHALL default on. Command preview SHALL support compact (default) and raw. Codemode SHALL support items (default), flat and native (Original).

#### Scenario: An option exceeds its upper bound

- **WHEN** the generation length exceeds 256
- **THEN** guidance uses 256, whereas an out-of-range summary width is rejected

### Requirement: Choose the transcript appearance

Display settings SHALL offer Classic, Codex-like and Claude-like presets for message, group and individual tool call presentation. The existing `display.messageAppearance` values SHALL still be accepted; `"pi"` and absence select Classic. A separate Tool row style choice SHALL follow the preset when omitted or apply its explicit style regardless of the preset. Both choices SHALL use the existing draft and Save contract.

#### Scenario: The user saves an alternate appearance

- **WHEN** the user selects and saves an alternate appearance
- **THEN** it applies to the current messages, groups and tool calls that follow the preset, and is used when settings are loaded again

#### Scenario: The user overrides the individual tool style

- **WHEN** the user selects a Tool row style and later saves a different preset
- **THEN** individual tool calls retain the selected style until the user chooses Follow preset
- **AND** the changes do not reset disclosure

### Requirement: Choose failure emphasis independently of the tool row style

Display settings SHALL offer Tool failure emphasis with Follow row style, Failure marker and text, and Whole failed summary. Omission SHALL use the default of the effective Tool row style. An explicit choice SHALL apply to any row style and survive a change of the preset or row style until the user chooses Follow row style. Saves SHALL use the existing draft contract and apply in place without resetting disclosure.

#### Scenario: Combine Classic rows and failure indicators

- **WHEN** the effective Tool row style is Classic and the user saves Failure marker and text
- **THEN** failed calls retain their Classic shape, while their names and arguments are not covered by the failure color

#### Scenario: Keep an explicit selection across appearance changes

- **WHEN** an explicit failure emphasis matches today's default and the user later saves a different Tool row style
- **THEN** the explicit emphasis is retained
- **AND** clearing it restores the currently effective row style's default

### Requirement: Apply changes only on successful Save

Save SHALL validate and persist the draft before applying it immediately without reload. Failed saves before replacement SHALL keep running settings unchanged and report the failure. Save SHALL refuse a detected file change since the dialog opened without claiming a lock against simultaneous writers. Closing the main menu without Save SHALL discard the draft.

#### Scenario: Move between categories without saving

- **WHEN** the user presses Back or Escape in a category or cancels a field editor
- **THEN** no file is written, the shared draft stays open, and cancelling a field leaves it unchanged

#### Scenario: Settings have changed on disk

- **WHEN** Save detects a change since the editor was opened
- **THEN** the editor does not overwrite it and directs the user to reopen the dialog
