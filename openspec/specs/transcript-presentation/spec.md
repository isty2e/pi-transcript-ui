# Transcript presentation

## Purpose

Make Pi's messages and tool activity easier to scan and inspect without changing execution or replacing the session transcript.

## Requirements

### Requirement: Preserve native execution and inspection

Compact presentation SHALL preserve Pi's execution, permissions and execution records. Opening an ordinary row SHALL keep its summary and use normal Pi expansion to show the selected renderer's own view, without imposing a preview length. Renderer-local controls and input within the body SHALL stay with the selected renderer. Derived rows SHALL NOT create tool calls or execution records.

#### Scenario: Inspect an ordinary collapsed call

- **WHEN** a user opens a compact call
- **THEN** the selected native body is available without calling the tool again or activating a renderer-local control

### Requirement: Align generated captions with the transcript content area

Generated tool, group, Code, notice and checkpoint captions SHALL fit the width assigned by the host after reserving its output padding on both sides when available. Indentation SHALL be inside that shared area and SHALL NOT change its right boundary. When the assigned width is positive, the inset SHALL leave at least one usable column. Native bodies and message backgrounds SHALL keep their own layout.

#### Scenario: Render captions at different indentation levels

- **WHEN** standalone summaries, groups or Code members are drawn in a pane with output padding
- **THEN** they have the same rightmost usable column, regardless of the left indentation within the content area

#### Scenario: Change Pi's output padding

- **WHEN** the host output padding changes without a resize
- **THEN** generated captions use the updated content boundary on the next draw

### Requirement: Compose through Pi rather than a peer extension

Transcript UI SHALL work without any optional renderer extension and SHALL NOT import, require, detect, or special-case one. Renderer extensions remain independent. For actual calls, Transcript UI SHALL use the renderer selected by Pi, not invoke a peer-specific integration. It SHALL NOT fabricate calls, events, arguments or results to obtain a renderer.

#### Scenario: Run with or without Tool Views

- **WHEN** Tool Views is absent or present during a supported actual call
- **THEN** Transcript UI uses the same presentation path and displays the renderer Pi selects in that installation

### Requirement: Group adjacent eligible calls

Adjacent calls with the same key SHALL group within the transcript or among siblings of one Code scope. Separate (flat) SHALL use projected order; a retained scope with identified calls ends a run. Script details SHALL NOT count or split a run. Equivalent call evidence SHALL use the same policy in all layouts. Counts SHALL count calls, not operations inside a call. Mixed groups SHALL NOT label every member as the same operation.

#### Scenario: A standalone writer separates two mutations

- **WHEN** a writer listed in standalone or a built-in excluded by the selected fallback sits between eligible mutations
- **THEN** the writer stays separate and the calls on opposite sides are not combined

#### Scenario: Tool-only response boundaries

- **WHEN** eligible calls span completed tool-only assistant responses that contribute no visible content in Pi's standard assistant renderer
- **THEN** those responses do not split the run, but prose, thinking, notices, streaming assistant responses and grouping key changes do

#### Scenario: An unrecognized item sits between eligible calls

- **WHEN** a transcript item has no recognized role in grouping
- **THEN** it stays in place with its original rendering and ends the run, even if it draws no rows

#### Scenario: Native chat changes before the next presentation read

- **WHEN** Pi mounts several cards or inserts, removes, or replaces a card in the middle of the transcript
- **THEN** the next draw or opening of transcript navigation reflects the current order and adjacent groups, even if no intervening frame was drawn
- **AND** surviving groups and members keep their independent disclosure choices under the existing inheritance rules

#### Scenario: A Code card is replaced by tool activity

- **WHEN** adjacent verified calls, including promoted Code activities, have the same grouping key in Separate (flat)
- **THEN** they can form one group across replaced Code cards, in the presented order
- **AND** promoted members use the same independent disclosure and native bulk output controls as ordinary tools

#### Scenario: A retained Code boundary separates eligible calls

- **WHEN** a retained Code scope with identified child activity remains between calls in Separate (flat)
- **THEN** those calls are not joined across the retained scope, even if they share a grouping key

#### Scenario: Shell launches and Code executions have adjacent single rows

- **WHEN** Related activities applies to adjacent shell launches and supported Code invocations represented as one call
- **THEN** they may group as execution calls, with the original row and its own renderer available for each member
- **AND** a shell session's output check or input submission is not a launch; Same operation distinguishes shell launches from Code execution

### Requirement: Give each eligible call one grouping key

Style none SHALL leave every call separate. Otherwise standalone SHALL veto grouping. An eligible call SHALL use its first matching rule, or the selected style for unmatched calls. Different explicit rules SHALL have distinct keys, separate from fallback keys.

#### Scenario: Earlier matching rule wins

- **WHEN** one rule names write and a later rule matches file-change
- **THEN** calls named write join the earlier rule even without a known operation, while other calls recognized as file-change use the later rule

#### Scenario: Explicit rule admits a tool outside its default list

- **WHEN** a built-in removed from a default list matches an explicit rule and is not in standalone
- **THEN** it uses the explicit rule; without such a rule it stays separate

### Requirement: Use the selected fallback grouping style

Related SHALL keep the exploration and mutation families and group adjacent shell launches and single-row Code executions. Code scopes with separate child activity SHALL NOT join the fallback execution group. Same-operation SHALL narrow fallback groups to identical recognized operations. Rules-only SHALL leave unmatched calls separate. Rules and same-operation SHALL NOT infer an unavailable operation.

#### Scenario: Adjacent operations differ

- **WHEN** related would admit sequential Read, content search, path search and List calls into one family
- **THEN** same-operation joins only adjacent calls of the same recognized operation within that family

#### Scenario: An exact-name rule matches unavailable operation evidence

- **WHEN** a historical call has a known name but its file-operation definition is unavailable
- **THEN** an exact-name rule can match it but an operation selector cannot infer a file operation from that name

### Requirement: Recognize operations without inferring effects

Recognized Read, Write and Edit operations SHALL use applicable tool definitions; Patch SHALL use supported patch requests. File-change SHALL match Write, Edit or Patch; search SHALL cover content and path search. Commands SHALL NOT be inspected for file changes. Selection or success SHALL NOT establish applied file changes.

#### Scenario: A shell call modifies a file

- **WHEN** a Bash command might change a file
- **THEN** it can match a Bash name rule but does not qualify for file-change based on its command text

### Requirement: Summarize actual members of configured groups

Group headings SHALL count evidenced activities, independent of grouping rules and appearance. Use plain tool-call counts when the kind is unknown or a breakdown will not fit. A heading SHALL distinguish counts of tool activity from counts of targets or measured results and shall not imply that pending, running, failed, cancelled or unconfirmed activity succeeded.

#### Scenario: Group different file tools and shell calls

- **WHEN** a Write and a Patch form one group and two shell commands form another
- **THEN** the captions can read "1 write, 1 patch" and "Ran 2 commands"
- **AND** this does not claim the file operations touched two different files or that the shell processes exited successfully

#### Scenario: A rule groups different known operations

- **WHEN** a displayed group contains two reads and a search
- **THEN** it shows "2 reads, 1 search" when that breakdown fits
- **AND** it does not attach an unscoped measurement to mixed activities

#### Scenario: Names do not establish a common operation

- **WHEN** a group contains two recognized edits and an unclassified tool
- **THEN** it counts the unknown member separately as another tool call without attributing file changes to it

#### Scenario: A configured group contains cancelled activity

- **WHEN** members are pending, running, failed, cancelled or unconfirmed
- **THEN** the caption identifies those states without reporting them as successful
- **AND** the display drops optional measurements and then the detailed breakdown before dropping the count or exceptional status that can still fit

#### Scenario: File wording leaves too little room for a measurement

- **WHEN** a group can fit its measured line or change count with the activity count but not with the optional file wording
- **THEN** it shows the activity count and keeps the measurement

### Requirement: Apply user wording independently of grouping

An explicit rule's heading SHALL prefix the group's quantities in place of the automatic action wording. inProgress applies while a member is running; completed applies after all calls settle with known, non-cancelled outcomes. Other phases retain automatic wording. Overrides SHALL NOT affect membership, counts, status, metrics, or disclosure.

#### Scenario: A custom heading still shows a failure

- **WHEN** a group with completed set to Checked finishes with a failed member
- **THEN** its header uses Checked before the count and retains the failure status

#### Scenario: A long custom heading reaches the row limit

- **WHEN** a custom heading would push the group count or status past the available columns
- **THEN** the display shortens the heading to keep the count and status visible when they fit, without changing the saved wording

#### Scenario: Completion is cancelled or unknown

- **WHEN** a rule has a completed override but at least one settled member was cancelled or its completion is unknown
- **THEN** the automatic wording and applicable statuses are used

### Requirement: Keep tools in opaque containers with their renderer

Transcript UI SHALL leave tools inside opaque entries of the attached transcript to the container that owns them. It SHALL NOT discover or regroup those tools or add them to its navigator.

#### Scenario: A renderer owns a container of tools

- **WHEN** an opaque transcript component contains calls that would otherwise be eligible for grouping
- **THEN** the component keeps its rendering and controls, and the calls inside it do not participate in surrounding groups or Transcript UI navigation

### Requirement: Keep disclosures independent

Groups and members SHALL have separate expansion states. New groups SHALL start folded unless they inherit an existing expansion. Execution phase SHALL update the summary without opening or closing the group. Closing a group SHALL hide members without losing their choices. The keyboard navigator SHALL traverse visible groups and members, toggle them independently, and restore editor focus on exit. The extension SHALL preserve Pi's native bulk output toggle.

#### Scenario: A running activity group is folded

- **WHEN** an ordinary group or Code activity group contains pending or running calls
- **THEN** its folded header shows available progress and failures, and opening or closing the group remains available
- **AND** member completion updates the summary without changing the group's expansion

#### Scenario: Reopen a closed group

- **WHEN** a group is closed and reopened
- **THEN** a previously expanded member is still expanded

#### Scenario: Use Pi's bulk output toggle

- **WHEN** Pi expands member outputs in bulk
- **THEN** their groups can open to reveal the outputs
- **AND** bulk collapse closes those outputs without independently folding the group headers

#### Scenario: A new member joins an existing folded group

- **WHEN** an appended member starts with its output expanded because of Pi's current default
- **THEN** the folded group stays folded and the member's output remains expanded when the group is opened

### Requirement: Support native Pi disclosure controls

Regular Pi SHALL support keyboard disclosure. Pi's native fullscreen SHALL support keyboard and mouse disclosure. Dedicated disclosure and navigation integration with pi-alternative-compositor is unsupported; use Pi native fullscreen for mouse disclosure.

#### Scenario: Open the navigator in regular Pi

- **WHEN** the presentation is attached in regular Pi and the user presses Ctrl+Shift+O or enters /transcript-ui tools
- **THEN** the navigator opens and permits independent keyboard disclosure

#### Scenario: Click a header in Pi native fullscreen

- **WHEN** the user clicks a visible group or item header in Pi native fullscreen
- **THEN** that header changes its own fold, and renderer-owned controls remain in their native bodies

### Requirement: Compact supported ordinary transcript notices in place

Pi Transcript UI SHALL fold a supported, visibly mounted ordinary notice to an unboxed line in its original position. The line SHALL retain its source-derived heading and material state. Unknown, ambiguous, already compact, and unsupported notices SHALL stay native. This presentation SHALL NOT expose hidden records or change session data.

#### Scenario: A supported notice is delivered or replayed

- **WHEN** Pi displays a supported notice from a live event or from history
- **THEN** the folded summary stays where Pi placed the notice and reflects the source heading and relevant state

#### Scenario: Pi cannot supply a supported notice presentation

- **WHEN** the source, summary, or native body cannot be established, or Pi does not mount any row
- **THEN** the extension does not add a folded replacement

### Requirement: Open an ordinary notice to its native body

Opening a compact ordinary notice SHALL show the body Pi's selected renderer provides in its expanded state, with its controls intact. Pi's bulk output action SHALL continue to expand and collapse such notices. Ordinary notices SHALL still separate adjacent tool runs and SHALL NOT enter tool grouping or the tool navigator.

#### Scenario: The reader opens a folded notice

- **WHEN** the reader activates the folded line
- **THEN** the Pi-rendered expanded body is available without opening a second collapsed card

#### Scenario: The renderer provides no expanded content

- **WHEN** an individual or bulk expansion requests the body of a mounted notice with a native folded card, and the renderer provides no expanded content
- **THEN** the notice keeps its native folded card in the same position

### Requirement: Keep unsupported surfaces native

After a tool-row attachment failure, tool rows and dependent Code display SHALL use Pi's original presentation and controls until attachment succeeds. Checkpoints SHALL remain available while their independent source and attachment are valid. Diagnostics SHALL distinguish unsupported capability, unexpected errors and incomplete cleanup.

#### Scenario: The interactive transcript cannot be attached

- **WHEN** the host provides an unsupported transcript container
- **THEN** its original cards and controls remain available, and the extension reports the unsupported surface

#### Scenario: A tool-row failure leaves checkpoint display available

- **WHEN** tool-row attachment fails but the checkpoint projection's own source and attachment are valid
- **THEN** the tool rows and dependent Code display use Pi's original presentation and the checkpoint remains independently available

### Requirement: Keep per-component fallback and cleanup local

An individual component whose structure cannot be safely adapted SHALL stay native with a diagnostic without preventing compatible rows from attaching. This is separate from Pi's selection of body renderers. Detection of arbitrary live structure overrides and repair of later foreign replacements are unsupported. Cleanup SHALL restore only changes the extension still owns.

#### Scenario: Cleanup encounters a later replacement

- **WHEN** another extension replaces a change owned by this extension
- **THEN** detaching the presentation leaves the replacement in place

### Requirement: Style native user and assistant transcript messages

Classic SHALL remain the default appearance. Codex-like and Claude-like SHALL mark compatible user and assistant text and align wrapped text. Compatible user cards SHALL follow the selected theme fill and vertical padding independently of role markers. Preserve message content, shell integration markers and native controls without changing Pi’s theme or renderer settings. Compatible Pi-Bolt hosts retain native memory compaction.

#### Scenario: A transcript is restored or a reply streams

- **WHEN** an alternate appearance is active and Pi mounts a compatible user or assistant message
- **THEN** the visible message receives its role marker, but a tool-only assistant does not gain a line or change the adjacent group

#### Scenario: The user selects visible transcript cells

- **WHEN** the user makes a native fullscreen selection across a displayed role marker
- **THEN** Pi copies the selected cells, including the marker

#### Scenario: The user changes only the transcript appearance

- **WHEN** the appearance changes or returns to Classic
- **THEN** the mounted message and group presentation updates without resetting any fold or changing the surrounding UI

#### Scenario: Pi-Bolt compacts a styled reply

- **WHEN** Pi-Bolt compacts and replaces a completed reply in an alternate appearance
- **THEN** the replacement keeps its appearance and group boundaries, and Pi-Bolt still restores the reply when the user clicks its content

#### Scenario: Keep outer spacing compact in Codex-like appearance

- **WHEN** Codex-like follows its defaults on a compatible transcript
- **THEN** the user card shades its message rows and vertical padding, and expanded tools omit the separate leading body gap when it is recognizable
- **AND** Claude-like instead leaves out the user card padding while shading the message rows

### Requirement: Adjust decorative gaps without changing content

Normal block spacing SHALL show one decorative leading row at each managed block start, including projected notices with a recognized native separator. Compact SHALL omit that row. Group continuations SHALL NOT add a block separator. Expanded tool output spacing SHALL independently control the gap of a compatible tool body. Unrecognized host and renderer layouts retain their native spacing.

#### Scenario: A notice separates two tools

- **WHEN** a supported ordinary notice is displayed between tool calls
- **THEN** the calls remain separate in both spacing modes, and Normal shows one decorative row before the notice while Compact shows none
- **AND** opening, folding or restoring the notice does not move its outer separator into the body or change renderer-owned spacing

#### Scenario: An ordinary notice renderer declines to expand

- **WHEN** the notice falls back to a native folded card with a recognized outer separator
- **THEN** the same block spacing applies without duplicating the separator or changing the native card

#### Scenario: Compact spacing and an expanded tool

- **WHEN** the user compacts blocks but retains the gap before tool output
- **THEN** known outer gaps are omitted while the tool body retains its leading gap and controls

#### Scenario: A Code child opens with a compatible tool renderer

- **WHEN** the user opens a verified tool call in the nested or flat Code view
- **THEN** its leading gap follows the same tool output spacing choice as a direct call
- **AND** Script output and saved previews keep their separate layout

#### Scenario: Body content contains blank lines

- **WHEN** decorative user padding, block separators or the leading tool gap are omitted
- **THEN** message and tool output content, internal renderer layout and the blank row that separates prose from thinking remain intact

### Requirement: Separate prose from following thinking within a reply

Across transcript appearances, a visible thinking block following prose within one compatible native reply SHALL be separated from the prose by a blank row. The extension SHALL add a row only when Pi has not already separated the blocks. The spacing SHALL preserve native disclosure and leave message data unchanged.

#### Scenario: Prose is followed by visible thinking

- **WHEN** a rendered prose block is immediately followed by a visible collapsed thinking label or expanded thinking block in the same reply
- **THEN** a blank row separates the blocks, and selecting the thinking block still uses Pi's native disclosure
- **AND** clicking the added blank row does not toggle thinking

#### Scenario: Pi already separates the blocks or renders no thinking

- **WHEN** Pi already provides a blank row, thinking is absent, or thinking precedes prose
- **THEN** the extension does not add a blank row at that boundary

#### Scenario: Pi-Bolt compacts an observed reply

- **WHEN** Pi-Bolt compacts or replaces a compatible reply with the rendered layout the extension observed
- **THEN** the spacing is preserved without reopening the reply
- **AND** the reply can still be restored by its native interaction

### Requirement: Apply transcript appearances to tool groups

Classic SHALL keep its disclosure markers. Alternate appearances SHALL style existing groups in the transcript and among Code siblings without changing group membership, renderer-owned bodies, or disclosure targets. All appearances SHALL use the same evidenced counts, metrics, user headings and status, subject to available width.

#### Scenario: View or open a Codex-like group

- **WHEN** an existing tool group uses the Codex-like appearance
- **THEN** its heading starts with a bullet in both disclosure states
- **AND** when folded, the heading is followed by a bounded preview of member requests that fits the available width, with an omitted count when more members remain and the count fits
- **AND** the preview is part of the group’s one disclosure target, and individual tool rows are shown only on expansion

#### Scenario: Open or close a Claude-like group

- **WHEN** an existing group uses the Claude-like appearance
- **THEN** its heading is subdued and indented without a triangle in both disclosure states
- **AND** the same heading is available to open and close the group

#### Scenario: View an exploration group in Claude-like appearance

- **WHEN** a completed exploration group contains a search and two reads
- **THEN** its heading shows "1 search, 2 reads" when it fits, as in the other appearances

### Requirement: Style existing individual tool call summaries

The effective Tool row style SHALL apply to the transcript summaries of existing tool calls, including Code activities, without changing tool arguments, grouping, disclosure, or renderer-owned bodies. Style SHALL preserve the source of operation, phase, status, intent and measurements. Classic SHALL retain its existing presentation when no independent emphasis overrides it.

#### Scenario: Expand a Codex-like tool summary

- **WHEN** a tool summary uses Codex-like row styling
- **THEN** its heading uses the same bullet when folded or expanded, subject to the available width

#### Scenario: Style a settled shell call

- **WHEN** a shell call has an admitted command target
- **THEN** Codex-like can show a bullet with its existing action summary and Claude-like can show the tool name with its target in parentheses, subject to the available width
- **AND** changing the style does not rerun the call or replace its expanded body

### Requirement: Limit status color to the selected part of a tool summary

Failed tool captions SHALL use the Pi theme's error color on the selected icon, name or action, argument caption and error text. Purpose, group headings, auxiliary Code output and native bodies SHALL retain their normal styling. A custom caption SHALL retain its textual failure indication ahead of optional details when it fits.

#### Scenario: Use the row style's default

- **WHEN** the user leaves Error highlight on Style default
- **THEN** Classic keeps its full-caption failure color and subdued purpose
- **AND** Codex-like and Claude-like color the marker and failure label only

#### Scenario: Load an existing explicit highlight

- **WHEN** a saved setting uses `marker-and-text` or `whole-summary`
- **THEN** it retains its existing behavior, coloring only the marker and failure label or coloring the full caption with a subdued purpose, respectively

#### Scenario: Change emphasis without changing the call's shape

- **WHEN** the user selects only icon and tool name for a Claude-like failed call
- **THEN** its marker and name use the theme's error color, arguments and error text keep their usual color, and its call shape is retained

#### Scenario: Keep a narrow failure visible without using color

- **WHEN** the selected highlight contains no parts and the caption is too narrow for the complete failure label and call
- **THEN** the summary uses a shorter failure indication without requiring a selected color

#### Scenario: Distinguish confirmed success from an unfinished shell session

- **WHEN** a Codex-like or Claude-like row has positive evidence that the individual call succeeded
- **THEN** its marker uses the theme's success color, independently of failure emphasis
- **AND** Code aggregates, cancelled or unconfirmed calls, and exec_command or write_stdin without a validated zero exit remain neutral unless marked failed by their producer

### Requirement: Expose discovery and navigation commands

The interactive extension SHALL expose /transcript-ui help, /transcript-ui settings and /transcript-ui tools, including subcommand completion. The bare command SHALL show the installed version and help.

#### Scenario: Discover the installed command options

- **WHEN** a user enters /transcript-ui without an argument
- **THEN** the version and available subcommands are shown
