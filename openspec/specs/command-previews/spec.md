# Command previews

## Purpose

Fit requested commands into tool summaries without guessing which code executed or modifying the original command.

## Requirements

### Requirement: Provide a bounded first-line preview

Raw mode SHALL show the original first line with display normalization of line controls, without compact syntax, path, environment or substitution transformations. PowerShell SHALL use first-line presentation in either mode. When later lines contain non-whitespace source, an omission marker SHALL be shown if it fits; trailing whitespace-only lines SHALL NOT add one. Summary limits SHALL NOT affect expanded output. Preview shortening is not redaction.

#### Scenario: Raw command has more source

- **WHEN** a raw command has a nonblank line after the first
- **THEN** the first line remains unparsed and omitted content is marked when there is space

### Requirement: Use explicit shell evidence

For a recognized exec_command, Compact SHALL use shell-specific handling only when the declared shell explicitly identifies a supported executable. Missing, ambiguous or unsupported shells SHALL use a raw first line. A blank first line without a usable compact preview SHALL NOT produce an empty command target. Shell evidence selects preview syntax only; it does not establish which executable the provider ran.

#### Scenario: No shell is provided

- **WHEN** a supported exec_command has no explicit shell
- **THEN** preview selection does not infer the host's default shell

### Requirement: Compact supported outer commands only

Compact MAY shorten arguments, paths, assignments, expansions and opaque blocks while preserving recognized outer command names and separators. Newline boundaries SHALL differ from continuations. Counted omissions SHALL represent only known outer display units, not unparsed source. The preview SHALL NOT resume parsing after an uncertain boundary. Inputs that do not produce a Compact preview use first-line fallback.

#### Scenario: A command chain meets an uncertain boundary

- **WHEN** a recognized prefix leads into an unsupported zsh control body, modifier or other unsupported remainder
- **THEN** the preview can retain the prefix and one opaque remainder without inventing a stage count

#### Scenario: A safe word or comment does not end a script preview

- **WHEN** a Bash or zsh command uses a supported comment, assignment, named parameter expansion, quoted newline or numeric descriptor duplication
- **THEN** a verified following outer command remains eligible for the preview
- **AND** content within an argument does not start an outer command

#### Scenario: A known conditional body is omitted

- **WHEN** the preview verifies the end of an outer if block
- **THEN** the block is one display unit, not a list of its body commands
- **AND** a verified command after it remains eligible for the preview
- **AND** a body with an unproved end remains an opaque suffix

#### Scenario: A complete command fits on one line

- **WHEN** a single-line Bash or zsh command fits in the available columns
- **THEN** Compact may show the normalized line in full, including any block bodies

#### Scenario: A group or loop ends before another command

- **WHEN** Compact abbreviates a Bash or zsh brace group, a word-list or positional `for` loop, or a `while` or `until` loop with a verified end
- **THEN** the entire group or loop, including any nested blocks, counts as one outer unit
- **AND** its following operator and command remain eligible for display without exposing commands from the body

#### Scenario: A possible closing word is not a boundary

- **WHEN** a closing word or brace occurs in quoted text, a comment, a loop value, a heredoc body or a nested block
- **THEN** it does not close the enclosing block
- **AND** if the enclosing boundary cannot be confirmed, the preview keeps the rest opaque or uses the first-line fallback

#### Scenario: Braces occur inside a word

- **WHEN** a command argument or a `for` value has balanced unquoted braces within one supported shell word, such as `src/{a,b}` or `{1..3}`
- **THEN** the braces neither open nor close a command group, and the preview does not expand their contents
- **AND** a possible named descriptor such as `{fd}>out` remains opaque

#### Scenario: A structural budget is reached

- **WHEN** scanning reaches its source, word or stage budget after some outer commands have been verified
- **THEN** the preview can retain those commands without counting the unknown remainder

### Requirement: Skip only confirmed heredoc bodies

A confirmed outer heredoc SHALL omit the body and closing delimiter from the preview without hiding recognized surrounding commands. Unconfirmed bodies and heredocs inside opaque constructs SHALL NOT be parsed as outer commands.

#### Scenario: Another command follows a supported delimiter

- **WHEN** a command uses << or <<- with a nonempty bare or wholly quoted delimiter of letters, digits, underscore, dot, plus or hyphen
- **THEN** bodies match in declaration order on whole logical lines; <<- permits leading tabs and unquoted bodies respect continuations. The first known command after confirmed bodies remains available when space permits.

#### Scenario: The outer syntax is not supported

- **WHEN** the input uses a here-string, a heredoc inside command substitution, a redirection before the command name, or the unsupported >| and >>| forms
- **THEN** the parser cannot infer a confirmed boundary from that syntax, and keeps the uncertain tail opaque or falls back to the first line

#### Scenario: A zsh alias could expand to several commands

- **WHEN** a requested zsh command uses a name whose meaning depends on a runtime alias or options
- **THEN** the preview describes requested outer syntax only; it does not expand aliases or apply those options

### Requirement: Limit syntax color to supported Bash preview regions

Compact Bash MAY use Pi syntax colors for verified original regions and muted color for generated markers. Raw, zsh and opaque source SHALL NOT acquire Bash syntax colors. Failed rows SHALL retain their error appearance.

#### Scenario: An explicit zsh command is compacted

- **WHEN** the preview compacts an explicit zsh command
- **THEN** it does not use Bash syntax colors

### Requirement: Reuse command analysis across resizes

Compact's structural analysis SHALL depend only on the requested command and selected shell syntax. An active row SHALL reuse any analysis it has already performed for that command and syntax when the available width changes. The layout determines which parts fit, and the current theme applies to those parts.

#### Scenario: A command row narrows and widens again

- **WHEN** the same row displays an unchanged command and shell syntax across resizes
- **THEN** the row can show different portions of the command without rescanning its structure
- **AND** its text and color regions agree with a fresh preview at the same width and settings
