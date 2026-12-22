# Tool summaries

## Purpose

Show useful tool facts at a glance without claiming more than the request and result establish.

## Requirements

### Requirement: Distinguish phase from success

Activity captions SHALL use in-progress wording while queued or running, completed tense on known termination, and neutral wording for cancellation or unknown completion. The same rule SHALL apply to direct and retained calls without requiring a result body. Failure SHALL use the configured theme emphasis rather than a status suffix. Unknown activities SHALL keep their tool label. Ending a call's argument stream SHALL neither confirm nor by itself clear its provisional command.

#### Scenario: A failed call has completed

- **WHEN** a tool completes with an error
- **THEN** it can use completed tense without losing its error marker

#### Scenario: The first call finishes streaming while the second is still arriving

- **WHEN** a launch has a provisional command and Pi closes its argument stream while the same assistant message continues
- **THEN** ending that stream alone leaves the command available for a first-line preview on that live call
- **AND** a closing snapshot replaces the preview with its own command, clearing the old text if the field is absent or unusable
- **AND** this preview establishes no mode, default, shared target, progress or saved value
- **AND** normal message completion replaces it directly with what the final call establishes, even when the final command is empty or absent

#### Scenario: The partial message already reports a normal stop reason

- **WHEN** Pi shows `toolUse` on an update but has not yet delivered the final message
- **THEN** the update alone confirms no values or omissions
- **AND** losing the live match clears the preview and an old card cannot restore it

#### Scenario: Independent evidence settles the command field

- **WHEN** independent evidence settles the command field for a launch with a provisional preview
- **THEN** a confirmed empty string, known omission or known invalid value displaces the preview just as a nonempty string would
- **AND** withdrawing that evidence permits a preview only if the original live match and candidate still qualify

#### Scenario: Two calls are interrupted at different points

- **WHEN** Pi records two calls to a fixed launcher, closes the first argument stream while the second is open, then fails or aborts the turn without reporting an outcome for either call
- **THEN** both count, neither counts as a failure, and neither shows a provisional command
- **AND** the end of the first stream and the parsed arguments alone confirm neither command string, live or on replay
- **AND** if an independent record establishes just the first command for that call, only that command remains available

#### Scenario: Pi supplies the same argument object for different input text

- **WHEN** Pi finishes the assistant message normally and delivers the same effective arguments for two otherwise equivalent calls without reporting a parse error
- **THEN** the summaries interpret the arguments alike, including an empty object that Pi accepts as the request
- **AND** a placeholder object accompanied by an argument error establishes neither values nor omissions

#### Scenario: An interruption notice looks like a tool error

- **WHEN** a card shows the same error text for a turn interruption as for a call that returned an error
- **THEN** the turn notice alone supplies neither a failed call nor a returned body
- **AND** an error reported for the call counts as a failure unless the producer specifically identifies that call as cancelled
- **AND** these distinctions affect the summary without changing Pi's own display of the error

#### Scenario: Only the retry has a result

- **WHEN** an interrupted launch and a later normal launch share a call ID and only the retry has an attributable success
- **THEN** both count, only the retry uses completed tense and neither counts as a failure
- **AND** a card without a unique match cannot use that success on the strength of its ID

#### Scenario: Pi refuses calls at the output limit

- **WHEN** Pi reports a start and an error result for each of two fixed launch calls after hitting the assistant output limit
- **THEN** the summary counts two commands and two failures
- **AND** neither the interrupted message nor copies of its arguments establish values or omissions for either call, even if one argument stream ended before the limit
- **AND** neither the starts nor the errors establish process starts or exit codes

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

Reads SHALL count measured file text, not generic output lines, request limits or file size. A successful Write MAY count submitted lines, ignoring a final LF as an extra line. Losing the body alone SHALL NOT relabel that size as requested. Applied changes SHALL require a usable result diff, exclude write sizes and requested deltas, and SHALL NOT claim a net filesystem diff. Equivalent direct and Code evidence SHALL use the same measurements.

#### Scenario: Measure a generic output

- **WHEN** the extension measures a generic tool’s returned output
- **THEN** it SHALL omit the count for no blocks, an unreadable block or any non-text block
- **AND** otherwise it SHALL count logical lines as if all blocks were joined in order with one LF between adjacent blocks
- **AND** one empty text block measures zero; a final LF adds an empty line. Screen wrapping and output omitted by the tool do not contribute

#### Scenario: Grouped reads overlap or some cannot be measured

- **WHEN** all reads succeed and their requested paths are comparable
- **THEN** the caption can count distinct requested paths without resolving filesystem aliases
- **AND** each distinct call contributes its returned lines, even for the same path. Multiple displays of one proven call within that group contribute once to both the subtotal and its coverage
- **AND** a line subtotal states how many reads supplied the measurement

#### Scenario: Relative Read paths cannot be compared

- **WHEN** a read group lacks a required path base or contains a Read that is neither confirmed active (queued or running) nor confirmed successful
- **THEN** it uses the read count instead of a distinct file count; it can still name a target known to cover the whole Read clause
- **AND** a line subtotal states how many reads supplied the measurement

#### Scenario: Successful edits have the same comparable target

- **WHEN** repeated successful edits share a comparable target
- **THEN** Activity can name the edited file even if some or all result deltas are unavailable
- **AND** in an edit-only group Call can name the common target alongside the edit count, with or without measured changes

#### Scenario: A Read returns empty text

- **WHEN** a Read has a measured empty text body
- **THEN** it contributes zero lines; a missing or unmeasurable body does not contribute zero

#### Scenario: A request survives without a returned body

- **WHEN** a Read with a known start or limit, or a Write with known submitted size but no confirmed success, has closed without an available result body
- **THEN** the row can label that information as requested, including after confirmed cancellation or closure without a known outcome
- **AND** an active call or a restored call with no evidence of closure does not get this substitute
- **AND** a returned error body prevents the substitution even when it gives no measurement

#### Scenario: A successful Write loses its result body

- **WHEN** a Write of 42 submitted lines has confirmed success and only its result body expires
- **THEN** the size remains `42 lines`, not `requested 42 lines`; an empty submission likewise retains `0 lines`
- **AND** if success is no longer established but closure and submission size remain known and there is no body, the row can instead say `requested 42 lines` for the first submission

#### Scenario: A result measures changes independently of the request

- **WHEN** a successful call identified as an Edit by its declaration has a complete, usable result diff and a different requested change count
- **THEN** it retains both measurements for their respective uses; withdrawing the requested changes alone leaves the applied measurement intact
- **AND** a partial, failed or unmeasurable result supplies no applied measurement even when the request is complete

#### Scenario: A Read specifies a start or a limit

- **WHEN** closed Reads without returned bodies have different known starts and limits
- **THEN** a start of 50 without a limit can show “requested from line 50” without inventing a length
- **AND** a limit of 2 with an unknown start gives “requested up to 2 lines”, while a confirmed omission under Pi's default-start convention gives “requested lines 1–2”
- **AND** a limit of zero requests zero lines; none of these requests contributes a returned line count

#### Scenario: A Read result includes a continuation notice

- **WHEN** a successful Read returns file text with a verified continuation notice
- **THEN** only the measured file text contributes to the Read total
- **AND** if a correction makes the file text impossible to measure, the row and its group lose that contribution without substituting the generic output count

#### Scenario: Search or listing output is not a structured count

- **WHEN** a search or listing returns text containing results, context, a cutoff or an empty-result message
- **THEN** it does not label the number of output lines as matches, files or entries

#### Scenario: Exploration without a target

- **WHEN** a fixed content search, path search or listing loses its recorded arguments
- **THEN** it retains its operation and grouping eligibility without inventing a pattern or directory
- **AND** a known default directory for an omitted path is available only when the omission is established

#### Scenario: A historical exploration call has no declaration

- **WHEN** the historical record establishes that the declaration is absent and retains a complete request matching Pi's conventional `grep`, `find` or `ls` interface
- **THEN** each search requires a string pattern, while `ls({})` establishes a listing of `.`
- **AND** a missing or partial request, a parse-error placeholder, an unexplained option or a value outside that interface such as `path: null` does not qualify
- **AND** this fallback never overrides an unreadable or contrary declaration; a compatible fixed declaration still identifies the operation independently of the request

#### Scenario: A later text block changes

- **WHEN** a generic call returns one line in the first block and three lines in the second
- **THEN** its output measurement is four lines
- **AND** a reported change to two lines in the second block alone changes the measurement to three lines

#### Scenario: A generic result has no usable text measurement

- **WHEN** a generic result supplies only an image or a mixed body without a useful text measurement
- **THEN** its line count is omitted; an image may be shown as such

#### Scenario: An image and an unmeasurable body have different summaries

- **WHEN** a Read or a generic tool returns an image, with or without a text caption
- **THEN** an eligible summary can identify the image even when the host cannot display its contents, without counting caption lines
- **AND** an unmeasurable body without an identified image supplies no image label or line count; neither case turns requested lines into returned lines

### Requirement: Recognize bounded patch requests without inferring application

A tool named `apply_patch` with a compatible, edit-only declaration SHALL count as one edit even without usable input. Otherwise, patch recognition requires a compatible declaration and a complete supported request. Only valid, bounded input SHALL supply requested paths or changes. Summaries SHALL distinguish requests from applied changes and SHALL NOT read files, infer application or use grouping preferences to identify edits.

#### Scenario: The declaration identifies an edit but the request is missing

- **WHEN** `apply_patch` has a direct object declaration with one required string payload (`input`, `patch` or `patchText`), or requires string `type` and `path` and declares string `diff`, with no conflicting shape or competing mode
- **THEN** the operation is Edit even if Pi retained no arguments; neither a target nor a change count follows from the declaration
- **AND** the name alone without a compatible declaration does not establish an edit

#### Scenario: A complete patch envelope is submitted

- **WHEN** a compatible schema supplies a complete valid patch envelope
- **THEN** it can show requested targets and line changes; context lines do not count, repeats count separately, and a move immediately after its Update header is one target with both paths

#### Scenario: A patch has an unsupported update

- **WHEN** an update does not establish a valid hunk in a supported patch format
- **THEN** it supplies no requested changes; an independently identified edit stays an edit, otherwise presentation stays generic or native until the input establishes the operation

#### Scenario: A supported structured request is submitted

- **WHEN** a compatible schema supplies one complete file operation with the necessary inputs
- **THEN** the row can show the requested target and any changes established by the request

#### Scenario: Addition and deletion without old text

- **WHEN** a valid patch request adds and deletes files but does not establish what was deleted
- **THEN** the target count can remain, but neither the call nor a group containing it has a complete requested delta

#### Scenario: Inspect input limits

- **WHEN** the request is incomplete, exceeds the supported limits, or has control-bearing or ambiguous envelope paths
- **THEN** a retained prefix does not supply a target list or delta, and an edit identified by its definition still counts

#### Scenario: An edit fails before its request can be read

- **WHEN** a call identified as an edit by its definition has unusable input and a reported failure
- **THEN** it counts as one edit and one failure, with no invented path, requested delta or applied change

#### Scenario: A name does not settle the operation

- **WHEN** a tool named apply_patch has a definition that establishes a Read instead
- **THEN** its name cannot make the call an edit

#### Scenario: A general string input

- **WHEN** an unrelated tool takes a required string called `input` and no usable request is available
- **THEN** accepting the same input shape does not make it an edit

### Requirement: Use shell-session facts without inferring a session history

Shell summaries SHALL use bounded declarations. File roles take precedence. A fixed launch SHALL count regardless of arguments or acceptance. Competing modes SHALL require evidence of the selected mode. Shell summaries SHALL NOT echo stdin, show session IDs, join calls, infer process state from prose or replace native errors. Bash, PowerShell and shell-session calls and their groups SHALL omit output-line totals. Expanded calls SHALL keep the summary and selected native renderer.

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

- **WHEN** a request lacks a field required to identify the mode, or write_stdin has competing input roles, an unobserved alternative in a stream or truncated request, an unknown supplied field, a conflicting mode (including termination with empty text or a numeric wait, even zero), a malformed input, an ambiguous default or nonempty binary input
- **THEN** the summary retains the tool name or a neutral family label without inventing inputs or selecting an operation

#### Scenario: An exit receipt is present or incomplete

- **WHEN** the settled result supplies a supported, unambiguous structured exit receipt for that same call
- **THEN** it can show that exit code while preserving the tool's reported failure state

#### Scenario: A launch returns before the process exits

- **WHEN** a settled launch returns a recognized receipt showing that the session continued
- **THEN** the caption distinguishes the launch from a reported exit
- **AND** missing exit status alone does not establish a continuing session

#### Scenario: A fixed launcher receives an undeclared option

- **WHEN** a compatible declaration establishes a launch-only operation, as with Pi's `bash` or `powershell` or a fixed `exec_command`, and the request includes an undeclared option
- **THEN** the call counts as one command whether the option passes validation, causes rejection or disappears with the entire recorded request
- **AND** permission to supply extra properties does not by itself introduce a second operation
- **AND** a reported rejection counts as one failure, not an inspection or proof that a process started
- **AND** the summary neither changes the request nor requires the identity of the implementation

#### Scenario: An unrelated option and an omitted shell

- **WHEN** a complete request to a fixed `exec_command` includes an unrelated undeclared option but omits `shell`
- **THEN** the same Missing shell choices apply as without that option
- **AND** an explicit shell in the effective request or an unobserved tail cannot be treated as an established omission merely because the operation is fixed

#### Scenario: The declaration gives an option a different meaning

- **WHEN** a tool of the same name declares a choice between execution and inspection and the selected mode is unknown
- **THEN** it does not count as a command even with a printable command and a successful tool result
- **AND** neither the fixed-shell convention nor a fallback for missing declarations overrides that choice

#### Scenario: A historical shell lacks a declaration

- **WHEN** a historical `bash` or `powershell` call has no declaration and retains a complete request with a string `command` and only an optional numeric `timeout` apart from identified display metadata
- **THEN** the summary can count one command by the historical request shape
- **AND** neither the name alone nor a request with unexplained extra fields qualifies for this fallback
- **AND** without a declaration an explicit `timeout: null` is not a numeric timeout or a known omission; an unsupported or conflicting declaration does not qualify as absent

#### Scenario: A command field does not select a mode

- **WHEN** a tool can inspect or run a command and the request does not establish which mode was selected
- **THEN** neither its name nor a visible command string makes the call a launch
- **AND** an explicit grouping rule can place the call without adding a command to the count

#### Scenario: A complete command in an incomplete request

- **WHEN** the stream breaks off after the command value but before a possible inspection switch
- **THEN** the end of the stream does not establish the absence of the switch
- **AND** a complete request that establishes execution counts as a launch even when no preview fits

#### Scenario: Replay of an interrupted request

- **WHEN** a restored card has an unfinished command string and no current stream, with no final tool result or only the host's interruption notice
- **THEN** the row shows neither a provisional command nor a completed command string and does not infer an active call or a tool failure from the card
- **AND** a fixed launch still counts once; a confirmed cancellation and an unknown ending both use neutral wording

#### Scenario: A session request is missing

- **WHEN** the session tool is known but the request is unavailable, or the input under construction can still select a different mode
- **THEN** the row does not claim a check, send or stop
- **AND** a confirmed empty optional channel and a channel containing a single space still distinguish checking from sending in otherwise compatible requests

### Requirement: Keep operation evidence independent of grouping

Operation labels and metric eligibility SHALL follow the evidenced operation, not the configured group. Mixed groups SHALL describe recognized activities separately, count unclassified members, and SHALL NOT apply one kind's measurements to the group as a whole. Activity MAY show a measurement within its own clause. An edit clause SHALL NOT combine requested and applied measurements.

#### Scenario: A Read is assigned to a mutation group

- **WHEN** a grouping preference places actual Read calls in a mutation group
- **THEN** their operation evidence and measurements remain those of Read calls, not applied changes

### Requirement: Describe compound web requests without inventing results

A compatible compound web-only declaration SHALL identify a web call even without actions. A name alone cannot. Direct and Code captions SHALL distinguish web and image searches, page opens, link traversal and in-page lookup. They SHALL keep known actions, flag uninterpreted input and omit exact totals on partial evidence. Activity SHALL count each call once. Requests SHALL NOT establish result counts, execution order or success.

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
- **THEN** the caption does not assert a specific web action or action count
- **AND** a web-only declaration still identifies the call; a declaration offering other operations needs separate evidence selecting the web operation

#### Scenario: A web call loses its action list

- **WHEN** two adjacent calls use a declaration that supports only compound web requests and only the first retains a search
- **THEN** the group can count two web calls without claiming that both searched or that one search accounts for all actions
- **AND** an incompatible tool named web_run does not join the group by name alone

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

### Requirement: Derive summaries from independently available call facts

An identified call SHALL contribute its operation consistently to rows, grouping, activity counts, folded members and Code headings. The same facts and view context SHALL yield the same summaries regardless of source. Losing a fact SHALL remove only claims that depend on it. Neither target availability nor preview formatting SHALL determine the operation. The count refers to calls, not process starts, exits or successes.

#### Scenario: A group includes two commands without recorded arguments

- **WHEN** five adjacent successful calls to a launch-only tool qualify for one group, the last two have no retained arguments and none reports continuation
- **THEN** at sufficient width Activity says “Ran 5 commands” and Call counts five commands
- **AND** the last two Activity rows and their folded previews say “Ran command”; individual rows keep their own available timing when enabled
- **AND** Call keeps the tool name without empty parentheses, a byte count, a trace or another call's text in place of the command

#### Scenario: A fixed command tool has no usable command value

- **WHEN** only the command value of an identified launch-only call is missing, null, invalid or unfinished
- **THEN** the operation and its unit remain the same without manufacturing a command, accepting an invalid input or inferring a result
- **AND** a malformed non-selecting option on a fixed launcher can make the call fail without changing its operation
- **AND** a conflicting declaration or alternative mode cannot acquire that operation through a familiar name

#### Scenario: A command value has no usable preview

- **WHEN** a permitted command is empty, starts with a blank line or cannot fit the selected preview
- **THEN** the row uses the available preview or a grammatical targetless caption and counts one command
- **AND** a raw omission marker for later source takes no extra leading separator; an empty string alone gets no omission marker
- **AND** a lone command with no fitted target in a mixed group contributes “1 command” instead of a bare verb when the clause fits

#### Scenario: The invocation and its outcome have different evidence

- **WHEN** an identified command call has no text and only its tool status is known
- **THEN** a completed call uses completed tense, a failure keeps its emphasis and contributes one failure, and cancellation or unknown completion stays neutral
- **AND** tool status alone supplies neither an exit code nor evidence of a continuing process and cannot earn a shell-session success marker

#### Scenario: A result survives the loss of command text

- **WHEN** the same call has an independently confirmed exit code of zero or a continuing-session receipt and no command preview
- **THEN** the row can still show exit zero or distinguish a start from an exit, respectively
- **AND** an available zero duration is not missing; suppressing duration, changing width or changing preview style does not change the operation, membership or outcome

#### Scenario: Only a historical name is available

- **WHEN** a restored custom tool lacks a usable declaration at the occurrence and only its name resembles a shell launcher
- **THEN** today's registration cannot supply the missing operation and an explicit name-based group cannot turn it into a command

#### Scenario: Detail policy and activity are independent

- **WHEN** a conflicting shell request and an ordinary opaque tool both lack a known operation
- **THEN** neither can acquire an operation from an input preview or output line count
- **AND** a recognized shell-session interface still excludes stdin, session IDs and opaque argument previews, supplies no generic output-line total and requires a validated zero exit as well as success for a positive mark
- **AND** the ordinary tool can still show permitted input and measurable text output; its success mark depends on its own outcome, not the availability of either preview

#### Scenario: A fixed operation is not an optional target

- **WHEN** a known file operation or built-in command lacks its target
- **THEN** the caption can use a noun and count the operation without guessing a path, quantity or command
- **AND** identifying an edit from its definition alone does not establish which changes were requested

#### Scenario: A recognized edit uses a different tool name

- **WHEN** two tools with different names supply equivalent edits, with or without a known target
- **THEN** both use Edit in Call format and the same phase-appropriate edit verb in Activity format, including in folded previews

#### Scenario: A familiar name conflicts with the operation

- **WHEN** the tool is named read but the declaration establishes a write
- **THEN** the Call and Activity labels both describe a write and the call counts as a write, even when it matches a literal name rule

#### Scenario: Success decoration is independent of the Read file count

- **WHEN** an explicit Read rule groups two successful Reads of distinct absolute paths, each returning one measured line, with room for all counts
- **THEN** the group can report two files and two lines in both formats, regardless of whether a success mark is shown
- **AND** changing only the literal name from `load_sample` to `codemode` without changing the declaration, outcomes or grouping leaves those counts intact
- **AND** if one path instead becomes relative with no known base, the group can still report two reads and two lines but not a distinct file count

#### Scenario: A mixed group includes one Read with no path base

- **WHEN** one successful Read of `notes.md` with no known base and one search for `TODO` share an explicit rule and fit in the heading
- **THEN** Activity names `notes.md` without comparing paths; changing only the tool name from `load_sample` to `codemode` preserves `notes.md` and the individual Read's success mark in Codex-like and Claude-like styles
- **AND** losing success confirmation removes the positive mark, not the requested name or the search clause
