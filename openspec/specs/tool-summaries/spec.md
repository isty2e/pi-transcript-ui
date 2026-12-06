# Tool summaries

## Purpose

Show useful tool facts at a glance without claiming more than the request and result establish.

## Requirements

### Requirement: Distinguish phase from success

Activity captions SHALL use in-progress wording while queued or running, completed tense on known termination, and neutral wording for cancellation or unknown completion. The same rule SHALL apply to direct and retained calls without requiring a result body. Failure SHALL use the configured theme emphasis rather than a status suffix. Unknown activities SHALL keep their tool label.

#### Scenario: A failed call has completed

- **WHEN** a tool completes with an error
- **THEN** it can use completed tense without losing its error marker

### Requirement: Fit summary text without rewriting tool data

Within the transcript's content area, total row width SHALL include indentation, disclosure, status, counts and purpose. Command and purpose widths SHALL be ceilings, not reservations. Path labels MAY shorten without changing tool data or identity. Individual timing SHALL use available final recorded or observed duration, never a running stopwatch, provider text or sum of other calls. Source text in a summary SHALL be normalized to single-line plain text before width fitting and theme styling.

#### Scenario: Path labels become identical when clipped

- **WHEN** two requested paths shorten to the same text
- **THEN** they remain distinct for measurement and execution

#### Scenario: A path is too long for the row

- **WHEN** a known path does not fit
- **THEN** the preview keeps the prefix and a contiguous tail where possible, clips the prefix before the filename, and clips an oversized filename in the middle; search patterns and arbitrary labels are not treated as paths

#### Scenario: Duration is disabled or does not fit

- **WHEN** timing is enabled and a recorded duration, including a known zero, fits
- **THEN** it can be shown; otherwise omit it whole without suppressing native timing in the expanded body

#### Scenario: A Code row includes several timed calls

- **WHEN** a code invocation and some children have separate final timing evidence
- **THEN** the parent shows its own duration, not the sum, and children can use their own observed or recorded final durations

#### Scenario: Source text contains terminal formatting

- **WHEN** an individual summary, Code child row or group preview renders a label with terminal formatting or line controls
- **THEN** input formatting does not reach the painted row and the label still fits the available width
- **AND** the original request, result and native expanded body are unchanged

#### Scenario: A narrow row cannot show every detail

- **WHEN** an individual, grouped or Code summary has a known failure or other current state and the whole row does not fit
- **THEN** it fits the action and complete status phrases ahead of optional duration and purpose, shortening the target within the remaining columns
- **AND** when the action and status cannot coexist, it shows a shorter state indication or a status-only row if space allows
- **AND** resizing does not change the expanded body or the row's disclosure state

### Requirement: Keep read, write and applied change measurements distinct

Reads SHALL count measurable returned text, not limits or file size. A recognized successful write MAY count submitted lines without counting a trailing LF as an extra line. Applied change metrics SHALL require a usable result diff, exclude submitted write lengths and requested deltas, and SHALL NOT claim to be the net filesystem diff. Equivalent direct and Code evidence SHALL use the same measurements.

#### Scenario: Grouped reads overlap or some cannot be measured

- **WHEN** all reads succeed and their requested paths are comparable
- **THEN** the caption can count distinct requested paths without resolving filesystem aliases
- **AND** repeated reads count their returned lines again and can show the read count separately from the file count
- **AND** a line subtotal states how many reads supplied the measurement

#### Scenario: Relative Read paths cannot be compared

- **WHEN** a read group lacks a known path base for a relative path or includes an unconfirmed or unsuccessful read
- **THEN** it uses the read count instead of a distinct file count
- **AND** a line subtotal states how many reads supplied the measurement

#### Scenario: Successful edits have the same comparable target

- **WHEN** repeated successful edits share a comparable target
- **THEN** Activity can name the edited file even if some or all result deltas are unavailable
- **AND** Call can name the file when the applied changes are known and retain the number of edit calls

#### Scenario: A Read returns empty text

- **WHEN** a Read has a measured empty text body
- **THEN** it contributes zero lines; a missing or unmeasurable body does not contribute zero

#### Scenario: Search or listing output is not a structured count

- **WHEN** a search or listing returns text containing results, context, a cutoff or an empty-result message
- **THEN** it does not label the number of output lines as matches, files or entries

#### Scenario: A generic result has no usable text measurement

- **WHEN** a generic result supplies only an image or a mixed body without a useful text measurement
- **THEN** its line count is omitted; an image may be shown as such

### Requirement: Recognize bounded patch requests without inferring application

Patch summaries SHALL require a compatible bounded declaration and a complete valid request. Unsupported formats SHALL stay generic/native. Additions and removals SHALL stay labeled as requested. Recognition SHALL NOT read files or infer application. Exact-name preferences govern grouping, not patch recognition. Patch captions and counts SHALL use edit wording. Grouping and requested-change metrics SHALL retain the patch kind.

#### Scenario: A complete patch envelope is submitted

- **WHEN** a compatible schema supplies a complete valid patch envelope
- **THEN** it can show requested targets and line changes; context lines do not count, repeats count separately, and a move immediately after its Update header is one target with both paths

#### Scenario: A patch has an unsupported update

- **WHEN** an update does not establish a valid hunk in a supported patch format
- **THEN** it retains generic/native presentation; updated arguments can establish or revoke recognition and regroup adjacent calls

#### Scenario: A supported structured request is submitted

- **WHEN** a compatible schema supplies one complete file operation with the necessary inputs
- **THEN** the row can show the requested target and any changes established by the request

#### Scenario: Addition and deletion without old text

- **WHEN** a valid patch request adds and deletes files but does not establish what was deleted
- **THEN** the target count can remain but the complete delta is unavailable; a patch-only group may aggregate only requests, never application

#### Scenario: Inspect input limits

- **WHEN** the request is incomplete, exceeds the supported limits, or has control-bearing or ambiguous envelope paths
- **THEN** it retains generic/native presentation; a retained prefix is not treated as a complete target list or delta

### Requirement: Use shell-session facts without inferring a session history

Specialized summaries SHALL require exact names, compatible bounded declarations and compatible requests, with recognized file operations taking precedence. They SHALL NOT echo input, show session IDs, join calls, infer process state from prose or replace native error status. Bash, PowerShell, shell-session calls and groups containing them SHALL omit output-line totals. Expanded calls SHALL keep the summary and selected native renderer.

#### Scenario: Identify a compatible session request

- **WHEN** a bounded direct schema declares required string cmd for exec_command, or required numeric session_id and string chars for write_stdin, and supplied inputs establish the request
- **THEN** the row can show the command, check for valid empty or omitted optional input, or send nonempty text including whitespace and control input

#### Scenario: The input mode is ambiguous

- **WHEN** a complete request lacks a declared required field, or write_stdin has a truncated missing input, an unknown input field, an ambiguous default or nonempty binary input
- **THEN** it stays generic/native instead of filling in arguments from defaults or showing a polling request

#### Scenario: An exit receipt is present or incomplete

- **WHEN** the settled result supplies a supported, unambiguous structured exit receipt for that same call
- **THEN** it can show that exit code while preserving the tool's reported failure state

#### Scenario: A launch returns before the process exits

- **WHEN** a settled launch returns a recognized receipt showing that the session continued
- **THEN** the caption distinguishes the launch from a reported exit
- **AND** missing exit status alone does not establish a continuing session

### Requirement: Keep operation evidence independent of grouping

Operation labels and metric eligibility SHALL follow the evidenced operation, not the configured group. Mixed groups SHALL describe recognized activities separately, count unclassified members, and SHALL NOT apply one kind's measurements to the group as a whole. Activity MAY show a measurement within its own clause. An edit clause SHALL NOT combine requested and applied measurements.

#### Scenario: A Read is assigned to a mutation group

- **WHEN** a grouping preference places actual Read calls in a mutation group
- **THEN** their operation evidence and measurements remain those of Read calls, not applied changes
