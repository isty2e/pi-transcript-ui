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

For a recognized exec_command, Compact SHALL honor an explicit supported shell and use a raw first line for ambiguous or unsupported values. Only a complete request with no shell argument SHALL use the viewing profile’s Missing shell setting. Without a selected syntax the preview SHALL use a raw first line. A blank first line without a usable compact preview SHALL NOT produce an empty command target. Preview syntax does not establish which executable the provider ran.

#### Scenario: No shell is provided

- **WHEN** a complete exec_command omits the shell and the current profile selects zsh syntax
- **THEN** the live and restored Compact previews use the same layout and colors as an explicit zsh request
- **AND** neither the request nor the saved session gains a shell argument

#### Scenario: An explicit shell takes precedence

- **WHEN** the profile assumes Bash for missing shells but the request names zsh, pwsh or an ambiguous executable such as `zsh -fc`
- **THEN** zsh uses its own syntax and the other two keep the raw first line

#### Scenario: The argument record is incomplete

- **WHEN** a saved argument preview contains the command but may have omitted a shell field
- **THEN** the preview does not assume a shell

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

### Requirement: Color Compact Bash and zsh previews by role

Compact Bash and zsh command rows SHALL use Pi syntax colors for verified source text when available. Recognized outer separators SHALL use the theme’s operator color and generated omissions the muted color, whether the command fits or is shortened. Failure emphasis takes precedence. Raw, PowerShell and opaque requests SHALL NOT receive shell colors. If highlighting cannot be applied safely, the preview SHALL retain its plain text and width.

#### Scenario: An explicit zsh command is compacted

- **WHEN** an explicit zsh command is shown in Compact mode
- **THEN** it uses the same color roles as Bash, with syntax highlighting for the selected shell

#### Scenario: Literal punctuation resembles an outer separator

- **WHEN** a Compact row shows `echo 'a|b' && test -f x || echo done; cat x | head`
- **THEN** the outer `&&`, `||`, `;` and `|` use the operator color
- **AND** the quoted pipe retains its source highlighting

#### Scenario: Shortening a multiline sequence

- **WHEN** a Compact preview shows a line break as `↵` and skipped commands as `[+2]`
- **THEN** the arrow uses the operator color and the count uses the muted color
- **AND** any unverified text in the abbreviated tail stays plain

### Requirement: Reuse command analysis across resizes

Compact's structural analysis SHALL depend only on the requested command and selected shell syntax. An active row SHALL reuse any analysis it has already performed for that command and syntax when the available width changes. The layout determines which parts fit, and the current theme applies to those parts.

#### Scenario: A command row narrows and widens again

- **WHEN** the same row displays an unchanged command and shell syntax across resizes
- **THEN** the row can show different portions of the command without rescanning its structure
- **AND** its text and color regions agree with a fresh preview at the same width and settings

### Requirement: Prefer the command sequence over setup and arguments

Compact SHALL prioritize the first command or block after leading assignments, assignment-only exports and `set` option changes. It SHALL prefer the known end and intervening names to extra arguments. Short identifying arguments such as `-m pytest` take priority, but arguments of shell context commands such as `cd` and `trap` do not. Widening SHALL retain revealed names and the identifying prefix in source order. An unparsed remainder is not a known end.

#### Scenario: Widen past an argument boundary

- **WHEN** setup precedes `"$chem" -m pytest -q` and several later commands ending in `| head -20`
- **THEN** once `-m pytest` and `head` fit, increasing the command budget keeps both while making room for other commands

#### Scenario: No work follows setup

- **WHEN** all recognized commands are setup
- **THEN** Compact starts with the setup itself

#### Scenario: A change of directory precedes a pipeline

- **WHEN** there is room for `cd && python | tail` but not for the directory as well
- **THEN** Compact keeps all three names and both operators before spending columns on the directory

#### Scenario: More setup fits as the command area widens

- **WHEN** all work command names fit and some of their arguments are visible
- **THEN** Compact SHALL NOT remove those arguments to restore earlier setup commands or their details

#### Scenario: Timing or purpose gains space as the row widens

- **WHEN** an unchanged Compact Bash or zsh row has more room after its action and status
- **THEN** showing the duration or more of the purpose SHALL NOT shrink the command budget or displace a revealed command name

#### Scenario: Shortening a command does not add spaces around operators

- **WHEN** Compact shortens a Bash or zsh sequence separated by `;`, `&&`, `||` or `|`
- **THEN** Compact SHALL attach `;` to the preceding command
- **AND** on all other sides of a retained operator, Compact SHALL leave adjacent text together and reduce separating spaces or tabs to one space

### Requirement: Fold consecutive bindings without hiding command substitutions

When shortening a sequence, Compact SHALL group consecutive simple assignment or assignment-export commands as `[env×N]`, counting commands. Only commands bounded on both sides by a list boundary (start, end, newline or semicolon) qualify. Neither a command with inline assignments nor a binding with command substitution qualifies. In an assignment-only command, Compact SHALL represent each computed binding separately when space permits.

#### Scenario: A computed value splits a run

- **WHEN** a multiline preview has room for `A=1; export B=2 C=3; REV=$(revision); D=4; E=5` and the next command
- **THEN** two `[env×2]` markers surround `REV=$(…)` and the next command remains visible

#### Scenario: A binding belongs to a conditional or pipeline

- **WHEN** the preview shortens `make && A=1; B=2; C=3; D=4 | next`
- **THEN** only `B=2` and `C=3` can form a group

#### Scenario: A short assignment fits in the space of its marker

- **WHEN** Compact can replace a run of assignments within one command with `[env]`
- **THEN** it SHALL keep the assignments if their unabbreviated display takes no more columns than `[env]`, counting the spaces between them
- **AND** a single leading assignment command that fits in place of its omission marker SHALL NOT cost more than its own width when reserving room for later commands

#### Scenario: Multiple computed assignments share one command

- **WHEN** `A=$(first) B=$(second)` is shortened in a multiline preview with room for both bindings
- **THEN** it shows `A=$(…) B=$(…)` without creating a separator or another command

### Requirement: Indicate omitted command ranges in place

Compact SHALL mark omitted outer commands where they occurred. A count SHALL refer to the original known commands or blocks, including those in folded runs. A gap between visible commands SHALL retain the separators at its edges. An omission that includes an unknown remainder SHALL use an uncounted marker. If space is too short to label an omission, Compact SHALL indicate truncation.

#### Scenario: Keep the last pipeline command

- **WHEN** only the first and last commands and the gap fit in `first; middle1; middle2 | last`
- **THEN** the preview shows `; [+2] |` between those commands

#### Scenario: Only a short first command would fit

- **WHEN** `pwd && false` has only four columns
- **THEN** the preview indicates that `pwd` is not the whole request
