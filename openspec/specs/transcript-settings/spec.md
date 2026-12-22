# Transcript settings

## Purpose

Let users control summaries, grouping and intent in Pi or in a versioned settings file without silently changing their configuration.

## Requirements

### Requirement: Resolve and validate versioned settings

Settings SHALL use PI_TRANSCRIPT_UI_SETTINGS or, by default, extensions/pi-transcript-ui/settings.json under Pi's agent directory. A missing file SHALL load defaults without writing. Version 1 SHALL require grouping.exploration, grouping.mutation and intent. Version 2 SHALL validate every profile and the selected identity. Unknown keys, invalid values and files over 1 MiB SHALL be reported without rewriting.

#### Scenario: Read an older version-1 file

- **WHEN** a valid file omits the display object and standalone list
- **THEN** defaults fill those settings in use without changing the file
- **AND** the settings are available as the Default profile

#### Scenario: Keep compatible storage when possible

- **WHEN** only the implicit Default profile exists and all of its settings fit version 1
- **THEN** Save writes version 1
- **AND** additional profiles, a renamed Default or a new Custom highlight selection require version 2

#### Scenario: Reject an invalid inactive profile

- **WHEN** a version-2 file refers to a missing selected profile or has any invalid profile
- **THEN** the extension reports the invalid file rather than dropping a profile or guessing a selection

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

Rules SHALL accept read, search, list, file-change, write and edit as operation selectors. The settings reader SHALL accept patch as an alias of edit. The editor SHALL offer one Edit operation. Tool names in a rule SHALL use the same bounds and exact comparison as the existing lists. Repeated entries within one rule SHALL have no effect. Rules SHALL be allowed to overlap each other and the existing lists.

#### Scenario: A rule overlaps an exclusion

- **WHEN** a rule names a tool also listed in standalone
- **THEN** the rule is valid and remains saved, but the call stays separate

#### Scenario: A profile has separate patch and edit rules

- **WHEN** the first rule selects patch and the second selects edit, with no other matches or exclusions
- **THEN** the first rule matches all recognized edits, including ordinary edits
- **AND** reversing the rules gives the edit rule precedence over the same calls

#### Scenario: An exact tool name looks like an operation

- **WHEN** a rule lists apply_patch under tools
- **THEN** it continues to match that exact name, not every edit

### Requirement: Preserve legacy settings on load and save

An omitted style SHALL use related, and omitted rules SHALL mean no explicit rules. Save SHALL omit the default style and empty rules and preserve configured rules in order, irrespective of the selected style. A valid old file SHALL load without rewriting it. Grouping choices SHALL be preserved subject to the patch alias described above.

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

Tools & groups SHALL expose grouping style, rules in first-match order, exact-name lists and Code result organization. Rules SHALL support adding, editing, moving and deleting. Inactive rules or lists SHALL remain visible without being cleared. A rule editor SHALL show its heading preview, Match any entries and a separate heading action. Summary details SHALL contain display widths, command preview and timing; Tool purpose SHALL contain generation settings.

#### Scenario: A style disables part of the policy

- **WHEN** the user chooses Rules only or No grouping
- **THEN** the editor shows what is inactive and keeps the rule and tool-list drafts

#### Scenario: Change rule precedence

- **WHEN** the user moves an overlapping rule above another and saves
- **THEN** the new order takes effect immediately and is shown when settings are reopened

#### Scenario: View Code items without adjacent tool grouping

- **WHEN** No grouping and separate Code items are selected
- **THEN** calls are not grouped by adjacency and supported Code children still appear as separate items

### Requirement: Isolate tentative rule edits

Done SHALL validate a tentative rule and replace its entry in the settings draft; Escape SHALL discard the tentative rule. Reordering and deletion SHALL modify only the draft. Only an action that explicitly saves the draft SHALL persist it.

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

Intent SHALL default to enabled, language auto and a 48-code-point limit. It SHALL support en and zh-CN and clamp this limit to 16–256. Total row width SHALL accept a numeric cap or Auto (content width, default). All numeric width caps SHALL be 1–4096 terminal columns; command and purpose defaults are 120 and 48. Duration SHALL default on. Command preview SHALL offer Compact (default) and Raw. Codemode SHALL support Separate (nested) (`items`), Separate (flat) (`flat`) and Original (`native`).

#### Scenario: An option exceeds its upper bound

- **WHEN** the generation length exceeds 256
- **THEN** guidance uses 256, whereas an out-of-range summary width is rejected

#### Scenario: Choose the flat layout for one profile

- **WHEN** the user saves Separate (flat) under Tools & groups → Tool calls in Codemode
- **THEN** the profile stores `display.codemode` as `flat` in either supported settings version and applies it through the usual Save or Use flow
- **AND** changing appearance or selecting a different profile does not change that saved choice

#### Scenario: Load a profile that already selected flat

- **WHEN** a profile has `display.codemode` set to `flat`
- **THEN** it uses Separate (flat) even if the file was saved by a release where flat only removed indentation

#### Scenario: Save an automatic row width

- **WHEN** the user chooses Auto for Total row width in one profile
- **THEN** that profile saves `display.rowMaxWidth` as `"auto"` in either supported settings version and follows the content width allocated at render time, including after resize
- **AND** other profiles, native expanded output, and the command and purpose caps are unchanged

#### Scenario: Load profiles with and without a saved row width

- **WHEN** a profile is loaded in either supported settings version
- **THEN** an omitted row width uses Auto, and an explicit numeric width retains its cap

### Requirement: Choose a preview syntax for missing shell arguments

Summary details SHALL offer Missing shell under Command preview. In either settings version, `display.missingShell` SHALL accept `auto` (default when omitted), `bash`, `zsh` or `none` per profile. Auto SHALL use the viewing Pi process’s `SHELL` only if its executable name selects Bash or zsh, and show the result. Bash and Zsh SHALL select the named syntax regardless of the environment. None SHALL disable inference. Raw SHALL ignore this choice.

#### Scenario: Open an older profile with Auto

- **WHEN** the profile has no Missing shell setting
- **THEN** `/bin/zsh` shows Auto (zsh), `/bin/bash` shows Auto (bash), and an unset or unsupported `SHELL` shows Auto (none)
- **AND** restoring a session does not read a historical shell from the profile or write the resolved value back

#### Scenario: Change profiles with a command already on screen

- **WHEN** the user switches from Bash to None for a Compact preview of a multiline command with no shell argument
- **THEN** the row returns to a raw first line and the first profile still selects Bash

#### Scenario: Choose Raw with a saved syntax

- **WHEN** the user chooses Raw in a profile with Missing shell set to Zsh
- **THEN** previews use the raw first line and switching back to Compact restores the Zsh choice

### Requirement: Configure script sections independently of Code placement

Call & script output SHALL offer Show and Hide independently of placement. Save SHALL write the selected boolean as `display.showCodeSections`.

#### Scenario: Change the Code placement without resetting script details

- **WHEN** a profile selects Hide and changes from a separate layout to Original or another separate layout
- **THEN** the profile preserves `display.showCodeSections: false`
- **AND** the menu hides that setting in Original and offers the saved value in both separate layouts

### Requirement: Choose the transcript appearance

Appearance SHALL offer Classic, Codex-like and Claude-like presets for messages, groups and individual tool calls. The existing display.messageAppearance values SHALL still be accepted; pi and absence select Classic. A separate Tool row style SHALL follow the preset when omitted or apply its explicit style regardless of preset. Appearance edits SHALL affect only the draft until saved.

#### Scenario: The user saves an alternate appearance

- **WHEN** the user selects and saves an alternate appearance
- **THEN** it applies to the current messages, groups and tool calls that follow the preset, and is used when settings are loaded again
- **AND** it does not replace other profile settings

#### Scenario: The user overrides the individual tool style

- **WHEN** the user selects a Tool row style and later saves a different preset
- **THEN** individual tool calls retain the selected style until the user chooses Preset
- **AND** the changes do not reset disclosure

### Requirement: Choose transcript spacing and user card fill independently

Appearance SHALL offer separate choices for user message background, user message padding, transcript block spacing, and the gap before expanded tool output. Each MAY follow the appearance preset or use an explicit value, and a profile SHALL retain explicit values even when they match the preset. Theme choices select roles in the active Pi theme, not saved colors.

#### Scenario: Combine choices from different presets

- **WHEN** a profile uses one appearance with explicit background and spacing choices
- **THEN** its preview and saved transcript use those choices without replacing unrelated settings or resetting disclosure
- **AND** those choices survive loading the profile and switching its appearance until reset to Preset

### Requirement: Choose failure emphasis independently of the tool row style

Error highlight SHALL offer Style default or Custom selection of the icon, tool name or action, and arguments. Custom SHALL start with the currently effective selection. Explicit choices SHALL survive changes of preset or row style. Existing version-1 choices SHALL remain accepted. Saving only appearance SHALL apply in place without resetting disclosure.

#### Scenario: Combine Classic rows and failure indicators

- **WHEN** the effective Tool row style is Classic and the user chooses only the icon
- **THEN** failed calls retain their Classic shape, while their names and arguments are not covered by the failure color

#### Scenario: Keep an explicit selection across appearance changes

- **WHEN** an explicit highlight selection matches today's default and the user later saves a different Tool row style
- **THEN** the explicit selection is retained
- **AND** Style default restores the currently effective row style's default

#### Scenario: Restore the original legacy highlight in the draft

- **WHEN** the user changes the checked parts of a legacy highlight and restores the same set before saving, without resetting to Style default
- **THEN** the original highlight and its file-format compatibility are preserved, even after leaving and reopening Appearance

### Requirement: Choose tool caption format

Appearance SHALL offer Activity and Call for individual and group tool captions. An omitted format SHALL follow Tool row style, using Activity for Classic and Codex-like and Call for Claude-like. A saved format SHALL stay selected when either appearance or row style changes.

#### Scenario: Use activity captions with Claude-like appearance

- **WHEN** the user selects Activity and saves a Claude-like profile
- **THEN** individual and group captions use phase verbs without changing the row markers, grouping or disclosure

### Requirement: Apply changes only on successful Save

Actions that save settings or change profile selection SHALL validate and persist before applying presentation without reload. A failed replacement SHALL keep running settings unchanged and report the failure. A detected change since opening SHALL refuse the write without claiming a lock against simultaneous writers. Cancel SHALL discard only the current draft.

#### Scenario: Move between categories without saving

- **WHEN** the user presses Back or Escape in a category or cancels a field editor
- **THEN** no file is written, the shared draft stays open, and cancelling a field leaves it unchanged

#### Scenario: Settings have changed on disk

- **WHEN** a write detects a change since the editor was opened
- **THEN** the editor does not overwrite it and directs the user to reopen the dialog

#### Scenario: Replace the session during an accepted settings write

- **WHEN** a session is replaced after a settings action starts saving but before its final file swap has begun
- **THEN** the write is cancelled and a notice reports that outcome to the same window or dialog client

#### Scenario: Replace the session after the final file swap begins

- **WHEN** one or more replacement requests retire the same session during a settings file swap
- **THEN** the swap settles before any replacement session loads settings
- **AND** a single notice reports its actual result to the same window or dialog client

### Requirement: Save independent complete profiles

A profile SHALL hold all extension settings, including inactive rules and explicit overrides. Profiles SHALL have a distinct identity and a unique, nonblank single-line name of at most 64 Unicode code points after trimming. Rename SHALL NOT change identity. The settings file SHALL remember one selected profile. Profiles SHALL NOT hold Pi settings or session state.

#### Scenario: Save a trial without overwriting the source

- **WHEN** the user chooses Save as new profile with a modified draft
- **THEN** the complete draft is saved under the new name and used in this window
- **AND** the source profile stays as last saved

#### Scenario: Start from extension defaults

- **WHEN** there is no settings file, or the user chooses New from defaults with a starting appearance
- **THEN** the new profile starts with Separate (flat) and Call & script output set to Hide, with Classic for Default or the chosen starting appearance
- **AND** creating a profile from defaults uses it in this window without changing other saved profiles

#### Scenario: Load saved settings with omitted Codemode options

- **WHEN** version 1 or 2 settings omit one or both Codemode options
- **THEN** a missing `display.codemode` means Separate (flat) and a missing `display.showCodeSections` means Hide
- **AND** loading does not rewrite the file or replace either explicit choice

#### Scenario: Rename or delete a profile

- **WHEN** the user explicitly renames a profile or confirms deletion of an unused profile
- **THEN** only that profile's name or membership changes
- **AND** the editor does not offer removal of the last profile, the window's current profile or the file's selected profile

### Requirement: Use a saved profile without a second Save

Use SHALL persist the next-start choice and apply the saved profile in this window. If the current draft has edits, Use or creation from defaults SHALL allow saving those edits, discarding them, or continuing to edit. Saving the draft and switching SHALL be one file replacement.

#### Scenario: Return to a previous setup

- **WHEN** the user chooses Use on a saved profile after trying another one
- **THEN** its full saved configuration applies without a separate Save
- **AND** the other saved profile remains available

#### Scenario: Preserve edits while switching

- **WHEN** the user chooses to save edits before using another profile
- **THEN** both the edits and the selection are saved together, or neither changes

### Requirement: Keep window selection separate from file selection

Other running Pi windows SHALL NOT change when the file's selection changes. On opening settings, the editor SHALL identify this window's profile separately from a different startup selection. Edits SHALL target the window's profile, not silently substitute another profile.

#### Scenario: Another window selected a profile

- **WHEN** a window opens settings after a different window used another profile
- **THEN** it can edit its own profile, and a regular Save does not change the next-start choice

#### Scenario: The window's profile was removed elsewhere

- **WHEN** a running profile is no longer in the file
- **THEN** the editor identifies it as unsaved and allows saving it under a new name, using a saved profile, or cancelling
- **AND** Save does not overwrite a different profile

### Requirement: Choose the working indicator independently of transcript rows

Appearance SHALL offer Preset, Pi default and Static. Omission of `display.workingIndicator` SHALL follow the transcript preset; explicit `pi` and `static` override it in either settings version. Pi SHALL keep ownership of working text, visibility and lifecycle. Static SHALL show a fixed marker without animation ticks. On a host without the working indicator API, the choice SHALL remain saved and the indicator SHALL stay unchanged.

#### Scenario: Work with the default for the transcript preset

- **WHEN** Pi shows its working status and the profile follows Preset
- **THEN** Codex-like alternates `•` and `◦` at 600 ms
- **AND** Claude-like uses a star animation and Classic leaves the indicator to Pi

#### Scenario: Keep one working indicator while trying another appearance

- **WHEN** the user saves Pi default or Static and later changes the transcript preset or tool row style
- **THEN** the explicit working indicator survives
- **AND** choosing Preset again restores the selected transcript preset's indicator

#### Scenario: Apply a saved indicator during work

- **WHEN** Save or Use changes the effective indicator on a capable interactive host
- **THEN** Pi uses the new indicator in that window without a reload, including if the working row is already visible
- **AND** a move from a custom indicator to Pi default restores Pi's standard indicator

### Requirement: Choose title colors for notices and compaction checkpoints

Profiles SHALL store the Notice and Compaction title foreground choices: terminal default, Pi theme text or Pi theme muted. Without an override, Notice SHALL use the preset default and Compaction SHALL use the resolved Notice foreground. Explicit values SHALL persist in both settings formats, even when they match the default.

#### Scenario: Load settings with no title color overrides

- **WHEN** a profile uses any current preset and omits both title colors
- **THEN** both titles retain the terminal default foreground

#### Scenario: Mute only the checkpoint title

- **WHEN** the running profile uses the terminal default for notices and the muted theme color for compaction
- **THEN** the checkpoint title uses the current theme's muted foreground and ordinary notice titles keep the terminal foreground
- **AND** disclosure markers, status and warnings, expanded bodies and visible text are unchanged

#### Scenario: Follow the notice color again

- **WHEN** the user chooses Follow Notice for the Compaction title and applies the profile
- **THEN** its title uses the resolved Notice title color
- **AND** subsequent changes to the Notice title color also affect the checkpoint title

#### Scenario: Preview or apply title colors

- **WHEN** the user changes either title color in the Appearance editor
- **THEN** the preview reflects the draft, and the live transcript keeps the applied settings until Save or Use
- **AND** applying the setting changes the color of mounted supported titles without changing their disclosure state

### Requirement: Preview draft appearance inline

The interactive terminal Appearance screen SHALL show an inline sample in the active Pi theme. It SHALL reflect the draft's effective preset, tool row style, failure highlight and working indicator. Changing the draft SHALL update the sample without saving, changing the live transcript or executing a tool. The sample MAY be shortened to leave room for the focused setting in a small terminal.

#### Scenario: Adjust only color in the sample

- **WHEN** the user opens Custom and changes a failure highlight selection in Appearance
- **THEN** the sample shows the selected error-colored parts without another menu or applying the draft

#### Scenario: Compare group appearances

- **WHEN** the group example fits in the preview
- **THEN** it uses the transcript's group styling, member previews and configured row width for that preset

#### Scenario: Use settings through a non-terminal dialog host

- **WHEN** the host offers settings dialogs but no custom terminal component
- **THEN** the editor provides the same settings and save choices without the inline sample

#### Scenario: Try a working indicator in Appearance

- **WHEN** the Working indicator setting is focused
- **THEN** the inline preview shows a representative frame of the draft indicator
- **AND** the sample does not start a working row or an animation
