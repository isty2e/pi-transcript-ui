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

Specialized summaries SHALL require compatible bounded declarations and compatible requests, with recognized file operations taking precedence. They SHALL NOT echo input, show session IDs, join calls, infer process state from prose or replace native error status. Bash, PowerShell, shell-session calls and groups containing them SHALL omit output-line totals. Expanded calls SHALL keep the summary and selected native renderer.

#### Scenario: Identify a compatible session request

- **WHEN** a bounded direct schema declares required string cmd for exec_command, or one required numeric session target (session_id or sessionId) and a text or encoded input channel for write_stdin, and supplied inputs establish the request
- **THEN** the row can show the command, check for valid empty or omitted optional input, or send nonempty text including whitespace and control input

#### Scenario: Optional modes are added

- **WHEN** a complete request leaves additional optional fields unused without competing roles or a mode-changing or unknown default
- **THEN** it retains its summary, including an output check when optional text is omitted or empty and termination is absent or explicitly false

#### Scenario: A provider represents unused controls with null

- **WHEN** a known session option accepts one concrete type or null and the supplied value is null
- **THEN** the option is inactive, including on a stop request; only a result can establish acceptance or rejection

#### Scenario: Equivalent request roles

- **WHEN** the same session input, structurally identified shell command or compound web operation is exposed under another name
- **THEN** equivalent declared roles and effective arguments produce the same activity and grouping, unless overridden by a user rule; a name or ambiguous field alone does not establish a role

#### Scenario: Optional nulls and competing input

- **WHEN** Pi removes an optional non-nullable null before execution, or a competing input role has unresolved type
- **THEN** the summary treats the removed field as absent but cannot infer a poll from an unresolved alternative
- **AND** a competing input or session field remains ambiguous even if unused, unless the declaration rules out that role (including an intersection that allows only null)

#### Scenario: Identify actions from roles and values

- **WHEN** a tool's help text changes but its declared roles and effective arguments do not
- **THEN** the action and encoding stay the same; an ambiguous command field needs a compatible tool name or distinguishing shell options
- **AND** structured encoding or display metadata applies only to compatible channels. An active control must satisfy all applicable constraints, including exactly one alternative for oneOf.
- **AND** a neutral default inside a nullable option does not activate it. An implicit stop or other mode-changing default precludes an output check unless explicitly overridden.

#### Scenario: Request process termination

- **WHEN** a complete write_stdin request supplies session_id and a declared boolean terminate set to true, with no other active options apart from marked display-only intent
- **THEN** the activity describes a stop request, not a confirmed exit, output check, input submission or command launch
- **AND** an explicit group or Code summary counts one stop request even if the process had already exited

#### Scenario: The input mode is ambiguous

- **WHEN** a complete request lacks a declared required field, or write_stdin has competing input roles, an unobserved alternative in a stream or truncated request, an unknown supplied field, a conflicting mode (including termination with empty text or a numeric wait, even zero), a malformed input, an ambiguous default or nonempty binary input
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

### Requirement: Describe compound web requests without inventing results

For compatible compound web requests, direct and Code captions SHALL distinguish web search, image search, page opening, link traversal and in-page lookup. They SHALL preserve known actions alongside an indication of additional uninterpreted input, not claim an exact total on partial evidence, and count each call once in activity summaries. A request SHALL NOT establish a result count, an execution order or the success of its parts.

#### Scenario: Several actions in one request

- **WHEN** a search and an image search use the same query, with response length and search settings
- **THEN** both actions contribute separately, options and marked display-only intent contribute no actions, and expanding the row keeps the selected renderer
- **AND** known inactive options and sections (declared null or an empty action list) do not count as additional input; an unknown supplied field still does

#### Scenario: An additional section or item is not understood

- **WHEN** a request contains a recognized action and another supplied field or item that cannot be interpreted
- **THEN** its summary indicates other input without guessing the meaning from the field name or displaying the unknown value
- **AND** an unused optional declaration alone does not change the summary

#### Scenario: No action is established

- **WHEN** only empty lists, options or unsupported inputs are supplied, or the request is not yet complete
- **THEN** the caption does not assert a specific web action or count

### Requirement: Describe actual follow-up output

Activity captions SHALL use Received output for delivered follow-up output and No new output for a confirmed empty successful check. A missing receipt SHALL NOT imply empty output. Input, stop requests and failures SHALL retain their distinct meanings.

#### Scenario: Polling returns no output

- **WHEN** a successful check returns an empty output and a known exit code
- **THEN** the caption distinguishes no new output from the exit status

### Requirement: Summarize grouped web actions

An activity group of recognized web calls SHALL summarize requested actions across members when space permits. The call count and failures SHALL still count requests, not individual actions.

#### Scenario: Combine repeated requests

- **WHEN** a search and a compound request for the same search and a page open are adjacent group members
- **THEN** the activity caption can show two searches and one page open, while the call caption counts two web requests
- **AND** partial input remains indicated without guessing a total
