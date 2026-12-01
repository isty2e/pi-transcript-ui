# Tool summaries

## Purpose

Show useful tool facts at a glance without claiming more than the request and result establish.

## Requirements

### Requirement: Distinguish phase from success

Recognized summaries SHALL distinguish pending, running and completed calls. Completed tense SHALL mean completion, not success. Failed individual calls SHALL show an error indication and groups SHALL report failed calls separately. Missing measurements SHALL NOT be presented as zero. Unknown tools SHALL retain generic presentation unless evidence supports a specialized summary.

#### Scenario: A failed call has completed

- **WHEN** a tool completes with an error
- **THEN** it can use completed tense without losing its error marker

### Requirement: Fit summary text without rewriting tool data

Width SHALL include indentation, disclosure, status, counts and purpose. Command and purpose widths SHALL be ceilings, not reservations. Path labels MAY shorten without changing tool data or identity. Individual timing SHALL use available final recorded or observed duration, never a running stopwatch, provider text or sum of other calls.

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

### Requirement: Keep read, write and applied change measurements distinct

Reads SHALL count measurable returned text, not limits or file size. A recognized successful write MAY count submitted lines without counting a trailing LF as an extra line. A usable result diff MAY yield applied deltas. Applied group totals SHALL exclude Write lengths and request counts and SHALL NOT claim to be the net filesystem diff. Direct and recorded Code calls SHALL use the same measurement rules for equivalent evidence.

#### Scenario: Grouped reads overlap or some cannot be measured

- **WHEN** two of three grouped Read calls have measurable text
- **THEN** the partial total applies to two of three calls, counts returned lines again on repeats, and counts distinct requested paths without resolving aliases

#### Scenario: Relative Read paths cannot be compared

- **WHEN** a grouped Read has a relative path without a known base for that call
- **THEN** the group uses the call count rather than a distinct file count; measurable returned lines still contribute

#### Scenario: A Read returns empty text

- **WHEN** a Read has a measured empty text body
- **THEN** it contributes zero lines; a missing or unmeasurable body does not contribute zero

#### Scenario: A generic result has no usable text measurement

- **WHEN** a generic result supplies only an image or a mixed body without a useful text measurement
- **THEN** its line count is omitted from the row and the generic group does not report a total; an image may be shown as such

### Requirement: Recognize bounded patch requests without inferring application

Patch summaries SHALL require a compatible bounded declaration and a complete valid request. Unsupported formats SHALL stay generic/native. Additions and removals SHALL stay labeled as requested. Recognition SHALL NOT read files or infer application. Exact-name preferences govern grouping, not patch recognition.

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

Specialized summaries SHALL require exact names and compatible bounded declarations, with recognized file operations taking precedence. They SHALL NOT echo input, show session IDs, join calls, infer an exit, or replace native error status. Bash, PowerShell, shell-session calls and groups containing them SHALL omit output-line totals. Expanded calls SHALL keep the summary and selected native renderer.

#### Scenario: Identify a compatible session request

- **WHEN** a bounded direct schema declares the required string cmd for exec_command, or required numeric session_id and string chars for write_stdin, and supplied inputs establish the request
- **THEN** the row can show the command, check for valid empty or omitted optional input, or send for nonempty text including whitespace and control input

#### Scenario: The input mode is ambiguous

- **WHEN** a complete request lacks a declared required field, or write_stdin has a truncated missing input, an unknown input field, an ambiguous default or nonempty binary input
- **THEN** it stays generic/native instead of filling in arguments from defaults or showing a polling request

#### Scenario: An exit receipt is present or incomplete

- **WHEN** the settled result supplies a supported, unambiguous structured exit receipt for that same call
- **THEN** it can show that exit code; without a supported receipt for the same call it does not infer an exit from prose

### Requirement: Keep operation evidence independent of grouping

Operation labels and metric eligibility SHALL follow the evidenced operation, not the configured group. Mixed or insufficiently evidenced groups SHALL retain a general summary rather than claim the same operation for all members.

#### Scenario: A Read is assigned to a mutation group

- **WHEN** a grouping preference places actual Read calls in a mutation group
- **THEN** their operation evidence and measurements remain those of Read calls, not applied changes
