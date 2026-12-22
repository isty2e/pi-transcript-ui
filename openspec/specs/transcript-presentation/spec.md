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

For unmatched calls, Related SHALL use exact exploration and mutation lists first and exclude default names absent from both. For other unlisted names it SHALL group Writes and Edits as mutations, web calls together, and shell launches with single-row Code only. Same-operation SHALL also require identical known operations within a family. Rules-only SHALL leave unmatched calls separate. Rules and fallback SHALL NOT infer an operation.

#### Scenario: Adjacent operations differ

- **WHEN** related would admit sequential Read, content search, path search and List calls into one family
- **THEN** same-operation joins only adjacent calls of the same recognized operation within that family

#### Scenario: An exact-name rule matches unavailable operation evidence

- **WHEN** a historical call has a known name but its file-operation definition is unavailable
- **THEN** an exact-name rule can match it but an operation selector cannot infer a file operation from that name

#### Scenario: Web requests across deliveries

- **WHEN** a direct web call and a promoted web call are adjacent with no grouping override
- **THEN** Related and Same-operation can group them together without including unrelated file searches

#### Scenario: The name list and the operation disagree

- **WHEN** two eligible adjacent Edits are named `read` and `edit` with the default lists and no explicit rule
- **THEN** the first belongs to exploration and the second to mutation, so neither Related nor Same-operation joins them; both still count and display as edits
- **AND** an explicit Edit rule can join them before either fallback applies, unless grouping is disabled or a standalone exclusion applies

#### Scenario: An unlisted custom edit and an excluded built-in

- **WHEN** a recognized custom Edit is absent from all lists and the built-in `edit` has been removed from both grouping families
- **THEN** only the custom Edit qualifies for automatic mutation grouping; an explicit rule can still match either call unless excluded by standalone

### Requirement: Recognize operations without inferring effects

Recognized Read, Write and Edit operations SHALL follow the tool summary rules. An edit submitted as a patch SHALL be the same operation as any other edit. File-change SHALL match Write or Edit; search SHALL cover content and path search. Commands SHALL NOT be inspected for file changes. Selection or success SHALL NOT establish applied file changes.

#### Scenario: A shell call modifies a file

- **WHEN** a Bash command might change a file
- **THEN** it can match a Bash name rule but does not qualify for file-change based on its command text

#### Scenario: Adjacent edits have different amounts of detail

- **WHEN** an ordinary `edit` and two calls identified as edits through their `apply_patch` definitions are adjacent under default lists with no overrides, and only one of the latter has a complete request
- **THEN** Related and Same operation each form one group of three edits, as does a matching edit or file-change rule
- **AND** completing or withdrawing the optional details changes only the claims those details support

### Requirement: Summarize actual members of configured groups

Call SHALL count by kind. Activity SHALL order clauses by first occurrence and prefer common targets to counts. Use progressive tense for any queued or running call, past for all confirmed non-cancelled endings, otherwise neutral. Both SHALL count unclassified calls last and retain a failure tally when it fits. Count all edits. A change count SHALL use the applied sum and label any partial coverage. Only if none was measured may it show a complete sum labeled requested.

#### Scenario: Display membership and activity counts

- **WHEN** either caption format summarizes a group
- **THEN** membership, order, previews and controls follow display items, but failures, targets and measurements count each verified call once per group
- **AND** matching IDs, payloads or captions alone do not merge calls. A Flat group does not count replaced Code parents alongside their promoted children

#### Scenario: Two copies and a retry

- **WHEN** two adjacent cards show one verified two-line Read
- **THEN** both remain available with independent disclosure controls, but the group counts one Read and two lines, or one failure if that call fails
- **AND** a second two-line Read of the same path brings the group to two reads and four lines, even if it reused the ID
- **AND** a copy in another group contributes to that group independently

#### Scenario: Group different file tools and shell calls

- **WHEN** a Write targeting `notes.md` and an Edit with no known target form one group and two shell commands form another
- **THEN** Call can show "1 write, 1 edit call" and "2 commands"; Activity can show "Wrote notes.md · Edited (1 call)" and "Ran 2 commands" for completed calls without a continuing session
- **AND** this does not claim the file operations touched two different files or that the shell processes exited successfully
- **AND** Activity uses Started for confirmed continuing shell launches

#### Scenario: A rule groups different known operations

- **WHEN** two Reads of distinct comparable paths have succeeded and a search for TODO is running
- **THEN** Activity can show `Read 2 files · Searching "TODO"` and may include a measurement belonging only to the reads
- **AND** Call can show "2 reads, 1 search" without attaching an unscoped measurement to the group

#### Scenario: Names do not establish a common operation

- **WHEN** a group contains two recognized edits and an unclassified tool
- **THEN** it counts the unknown member separately as another tool call without attributing file changes to it

#### Scenario: A configured group contains cancelled activity

- **WHEN** members are pending, running, failed, cancelled or unconfirmed
- **THEN** the caption does not treat pending, cancelled or unconfirmed work as success
- **AND** Activity keeps a clause neutral when it has a cancelled or unconfirmed call but no active call
- **AND** neither format adds a pending, cancelled or unknown status phrase

#### Scenario: File wording leaves too little room for a measurement

- **WHEN** a group can fit its measured line or change count with the activity count but not with the optional file wording
- **THEN** Activity keeps the target wording before the measurement, and Call may show the count with the measurement alone

#### Scenario: Activity wording reaches the row limit

- **WHEN** an Activity group has too little space for all its targets and measurements
- **THEN** it leaves out measurements before shortening or omitting targets and preserves as much of the action wording as fits
- **AND** if it cannot show all action clauses, it marks the omission when space permits

#### Scenario: File counts during progress and after completion

- **WHEN** two calls of one kind target different comparable files, one succeeds and the other is confirmed running
- **THEN** Activity can show `Reading 2 files`, `Editing 2 files` or `Writing 2 files` for that kind even without measurements
- **AND** past-tense file counts require both calls to succeed; if one fails the heading counts calls and reports the failure instead
- **AND** a call with neither a confirmed outcome nor current queue or progress evidence does not qualify as active

#### Scenario: A common edit target does not require a change count

- **WHEN** two successful edits each request a single target, the paths compare equal and neither call has a usable result diff
- **THEN** Activity names the common target when it fits and Call can retain that name with the edit count in an edit-only group
- **AND** losing success confirmation for one edit removes its success mark and prevents a distinct file count, without changing the requested name
- **AND** if one request loses its target, the other still names that path individually but the heading can no longer claim a common target

#### Scenario: Edit calls, requested targets and distinct paths have different counts

- **WHEN** two successful edits have complete target lists `[a, b]` and `[a, c]` under the same known base, where the three path names are distinct
- **THEN** there are two calls, four requested entries and three distinct targeted files; Activity can say `Edited 3 files` even without a measured delta
- **AND** the same paths and outcomes give the same file count however the edits were submitted; the count does not assert verified filesystem effects
- **AND** if one edit fails or a necessary base is missing, the heading can still count two calls and four requested targets but cannot state a distinct file count
- **AND** withdrawing a target list loses the exact entry count too, not the edit count

#### Scenario: A move has two paths but one requested target

- **WHEN** one edit requests a move from `a` to `b` and a second requests an update to `b`
- **THEN** the heading can count two edits and two requested targets, not a common target or a distinct file count
- **AND** a clause with just the move can name `a → b`

#### Scenario: Requested and applied changes in the same group

- **WHEN** a clause has two edits, one with only an applied `+2 -1` and one with only a requested `+5 -2`
- **THEN** at sufficient width the edit clause reports `partial 1/2: +2 -1`, never `+7 -3`; the members retain their own measurements
- **AND** adding a requested `+1 -1` to the first edit completes the requested sum without displacing the applied subtotal
- **AND** withdrawing the applied measurement then changes the count to `requested +6 -3`; if either request measurement is also lost, no delta remains in the heading

#### Scenario: An unmeasured edit contributes no zero

- **WHEN** one of two edits has a measured applied `+2 -1` and the other has neither a requested nor an applied delta
- **THEN** the clause can show `partial 1/2: +2 -1` regardless of submission format
- **AND** a measured `+0 -0` for the other edit completes the applied total without changing its numeric value; at sufficient width the clause shows `+2 -1` without `partial`
- **AND** with no measured results and only one known request delta the clause has no change total

### Requirement: Apply user wording independently of grouping

An explicit rule's heading SHALL prefix the automatic group summary. inProgress applies while a member is running; completed applies after all calls settle with known, non-cancelled outcomes. Other phases retain automatic wording. Overrides SHALL NOT affect membership, counts, status, metrics, or disclosure.

#### Scenario: A custom heading still shows a failure

- **WHEN** a group with completed set to Checked finishes with a failed member
- **THEN** its header uses Checked before the automatic summary and retains the failure status

#### Scenario: A long custom heading reaches the row limit

- **WHEN** a custom heading would push the group count or status past the available columns
- **THEN** the display shortens or omits the heading to retain the automatic summary and status, without changing the saved wording

#### Scenario: Completion is cancelled or unknown

- **WHEN** a rule has a completed override but at least one settled member was cancelled or its completion is unknown
- **THEN** the automatic wording and applicable statuses are used

### Requirement: Keep tools in opaque containers with their renderer

Transcript UI SHALL leave tools inside opaque entries of the attached transcript to the container that owns them. It SHALL NOT discover or regroup those tools or add them to its navigator.

#### Scenario: A renderer owns a container of tools

- **WHEN** an opaque transcript component contains calls that would otherwise be eligible for grouping
- **THEN** the component keeps its rendering and controls, and the calls inside it do not participate in surrounding groups or Transcript UI navigation

### Requirement: Keep disclosures independent

Groups and members SHALL have separate expansion states, even after native row replacement. New groups SHALL start folded unless they inherit an existing expansion. Execution phase SHALL update the summary without opening or closing the group. Closing a group SHALL hide members without losing their choices. The keyboard navigator SHALL traverse visible groups and members, toggle them independently, and restore editor focus on exit. The extension SHALL preserve Pi's native bulk output toggle.

#### Scenario: A running activity group is folded

- **WHEN** an ordinary group or Code activity group contains pending or running calls
- **THEN** its folded header shows available progress and failures, and opening or closing the group remains available
- **AND** member completion updates the summary without changing the group's expansion

#### Scenario: Reopen a closed group

- **WHEN** a group is closed and reopened
- **THEN** a previously expanded member is still expanded

#### Scenario: Use Pi's bulk output toggle

- **WHEN** Pi expands member outputs in bulk
- **THEN** their groups open to reveal the outputs, even if Pi has replaced the rows since the last draw
- **AND** bulk collapse closes those outputs without independently folding the group headers

#### Scenario: A new member joins an existing folded group

- **WHEN** an appended member starts with its output expanded because of Pi's current default
- **THEN** the folded group stays folded and the member's output remains expanded when the group is opened

#### Scenario: Pi-Bolt replaces a selected tool with its compacted copy

- **WHEN** Pi-Bolt replaces a tool while its row is selected in the navigator
- **THEN** the same tool remains selected and toggling it closes and reopens the mounted output
- **AND** the configured output spacing is unchanged while the body is compacted and when Pi rebuilds it

#### Scenario: A fullscreen click arrives before the replacement rows are drawn

- **WHEN** Pi-Bolt replaces compacted rows and the user clicks a header before the next draw
- **THEN** the press selects the displayed header even if its next position has changed
- **AND** the same surviving disclosure acts on the mounted replacement, never on an unseen occupant

#### Scenario: A tool or group moves between press and release

- **WHEN** the user presses a tool or group header and Pi-Bolt replaces the tool rows before completing the click
- **THEN** the click requests the state offered by the pressed header on the surviving disclosure, at most once
- **AND** a rejected press or a disclosure that is no longer visible cannot toggle another control after a redraw

#### Scenario: A disclosure changes before a click finishes

- **WHEN** a new group has replaced the painted tool header, or the presentation is reattached during a press
- **THEN** the unfinished click is cancelled and the next click uses the newly drawn controls

#### Scenario: Pi-Bolt replaces members of a folded group

- **WHEN** Pi-Bolt replaces some or all members of a folded group with their compacted copies
- **THEN** the group stays folded even if every member output is expanded
- **AND** opening the group reveals the members with their previous expansion states

### Requirement: Support native Pi disclosure controls

Regular Pi SHALL support keyboard disclosure. Pi's native fullscreen SHALL support keyboard and mouse disclosure. Dedicated disclosure and navigation integration with pi-alternative-compositor is unsupported; use Pi native fullscreen for mouse disclosure.

#### Scenario: Open the navigator in regular Pi

- **WHEN** the presentation is attached in regular Pi and the user presses Ctrl+Shift+O or enters /transcript-ui tools
- **THEN** the navigator opens and permits independent keyboard disclosure

#### Scenario: Click a header in Pi native fullscreen

- **WHEN** the user clicks a visible group or item header in Pi native fullscreen
- **THEN** that header controls its own fold, and renderer-owned controls remain in their native bodies
- **AND** on Pi-Bolt a Transcript UI header requests the opposite of its displayed fold state, leaving an already satisfied request unchanged

### Requirement: Compact supported ordinary transcript notices in place

Pi Transcript UI SHALL fold a supported, visibly mounted ordinary notice to an unboxed line in its original position. It SHALL use the notice's own folded line or a source-derived heading that preserves relevant state. A missing type-specific summary SHALL NOT prevent use of the rendered notice's own folded line. Already compact or unsupported presentations SHALL stay native. Hidden records and session data SHALL remain unchanged.

#### Scenario: A supported notice is delivered or replayed

- **WHEN** Pi displays a supported notice from a live event or from history
- **THEN** the folded summary stays where Pi placed the notice and reflects its original heading and relevant state

#### Scenario: A notice has no source-specific summary

- **WHEN** a mounted notice provides a usable folded line but has no matching source-specific summary
- **THEN** that line supplies the compact presentation, including information and hints supplied by the renderer

#### Scenario: Pi cannot supply a supported notice presentation

- **WHEN** Pi mounts no row, neither a supported heading nor a folded line is available, or the source binding, disclosure state or native body cannot be established
- **THEN** the extension does not add a folded replacement

#### Scenario: The producer repaints a folded line

- **WHEN** a supported folded card's selected heading changes text or color without the renderer opening it
- **THEN** the current title stays on one unboxed line at the same spacing
- **AND** a one-line body that the renderer actually opens still uses its native layout

### Requirement: Open an ordinary notice to its native body

Opening a compact ordinary notice SHALL show the body Pi's selected renderer provides in its expanded state, with its controls intact. Pi's bulk output action SHALL continue to expand and collapse such notices. Ordinary notices SHALL still separate adjacent tool runs and SHALL NOT enter tool grouping or the tool navigator.

#### Scenario: The reader opens a folded notice

- **WHEN** the reader activates the folded line and the renderer supplies an expanded body
- **THEN** the Pi-rendered expanded body is available without opening a second collapsed card

#### Scenario: Pi opens a notice whose folded renderer leaves the click unhandled

- **WHEN** the compact line opens a supported notice through Pi's expansion control instead of a renderer action
- **THEN** the expanded body keeps its native controls and the line offers a matching collapse action
- **AND** collapsing returns to the same compact presentation in that position

#### Scenario: The renderer provides no expanded content

- **WHEN** an individual or bulk expansion requests the body of a mounted notice with a native folded card, and the renderer provides no expanded content
- **THEN** the notice keeps its native folded card in the same position unless that card also becomes unavailable in Pi-Bolt fullscreen

#### Scenario: The renderer also withdraws the folded card in Pi-Bolt fullscreen

- **WHEN** an individual or bulk expansion yields no body and the renderer no longer supplies the folded card
- **THEN** Transcript UI leaves that row to Pi's native presentation without restoring an old title or its controls

#### Scenario: The renderer folds its own body

- **WHEN** the renderer handles a body interaction that restores its folded line
- **THEN** the transcript returns to a single folded line without an open header over a second folded card

#### Scenario: The reader reopens one notice in Pi-Bolt fullscreen

- **WHEN** the reader activates a line the renderer folded while Pi still considers that notice open
- **AND** the renderer has not handled the activation and the same notice still needs opening
- **THEN** Transcript UI asks Pi to close just that notice and then reopen it once
- **AND** if the notice is replaced or a newer command intervenes during close, the original request stops without reopening it
- **AND** the expanded body, if supplied, has its native controls and a matching collapse action

#### Scenario: A renderer handles reopening in Pi-Bolt fullscreen

- **WHEN** the renderer handles the activation of its folded line or the body is already open before Transcript UI acts
- **THEN** Transcript UI does not close or reopen the notice again

#### Scenario: Bulk expansion after a renderer folds its own body in Pi-Bolt fullscreen

- **WHEN** Pi sends a bulk expand while it still considers the folded notice open
- **THEN** Transcript UI passes the request through without first closing the notice

### Requirement: Keep unsupported surfaces native

After a tool-row attachment failure, tool rows and dependent Code display SHALL use Pi's original presentation and controls until attachment succeeds. Checkpoints SHALL remain available while their independent source and attachment are valid. Diagnostics SHALL distinguish unsupported capability, unexpected errors and incomplete cleanup.

#### Scenario: The interactive transcript cannot be attached

- **WHEN** the host provides an unsupported transcript container
- **THEN** its original cards and controls remain available, and the extension reports the unsupported surface

#### Scenario: A tool-row failure leaves checkpoint display available

- **WHEN** tool-row attachment fails but the checkpoint projection's own source and attachment are valid
- **THEN** the tool rows and dependent Code display use Pi's original presentation and the checkpoint remains independently available

### Requirement: Preserve transcript presentation across display modes

On compatible hosts, regular and fullscreen views SHALL provide the same configured transcript presentation and tool navigation. The extension SHALL use the complete transcript order for grouping and navigation, even when this requires the host to load earlier rows. Preserving deferred loading at the expense of these features is a non-goal.

#### Scenario: Opening or redrawing a windowed transcript

- **WHEN** the host supplies a windowed transcript
- **THEN** supported saved and live rows use the configured message, tool, Code, checkpoint and notice presentation
- **AND** tool groups and their members can be expanded independently

#### Scenario: A group spans a window boundary

- **WHEN** only part of a run of related calls fits in the viewport
- **THEN** the group includes the entire run and navigation can reach its members in transcript order

#### Scenario: Switching between full-document and windowed views

- **WHEN** a supported native host switches modes
- **THEN** the same transcript controls and presentation remain usable without re-executing tools

#### Scenario: A host prints the transcript while leaving a windowed session

- **WHEN** the host switches to a full-document layout solely to print the transcript during exit
- **THEN** the extension does not start a new attachment for that output

### Requirement: Keep the fullscreen reading position through layout changes

On compatible native hosts, applying a transcript profile, toggling all tool outputs or returning from regular mode SHALL preserve the reader's choice to follow new output or read an earlier passage in the same transcript. Keep the first identifiable surviving passage at its original screen row as far as the layout allows. Exact character alignment after rewrapping and control of terminal scrollback are out of scope.

#### Scenario: Apply the same change in different modes

- **WHEN** a reader changes spacing before, during or after a round trip through regular mode without navigating
- **THEN** the same surviving content line appears at the same position in the final fullscreen layout
- **AND** regular mode still outputs the whole transcript

#### Scenario: The passage reaches a scroll limit

- **WHEN** a more compact layout or closing a menu places the reader at the end
- **THEN** new output does not pull the reader away
- **AND** reversing the layout change restores the original row when space permits

#### Scenario: Bulk disclosure changes earlier heights

- **WHEN** the reader expands or collapses all outputs and the passage remains visible in its message
- **THEN** height changes above it do not displace the passage

#### Scenario: The user chooses a different position

- **WHEN** the reader scrolls, uses search or selects text
- **THEN** restoration yields to the native interaction
- **AND** using Pi's jump-to-latest action resumes following new output

#### Scenario: The old passage cannot be identified

- **WHEN** the transcript is replaced or no surviving passage can be matched unambiguously
- **THEN** the extension leaves positioning to Pi rather than guessing from text, call IDs or old coordinates

#### Scenario: Read an earlier message on an older native Pi release

- **WHEN** a reader has scrolled up in fullscreen on Pi 0.85.1 or 1.1.0 and changes profiles, toggles all tool outputs or returns from regular mode
- **THEN** the first identifiable surviving passage stays as close as possible to its previous screen row
- **AND** the reader does not start following new output just because the transcript got shorter

### Requirement: Preserve native movement through transcript history

On stock Pi and Pi-Bolt, Transcript UI SHALL preserve the result of each supported movement on the same configured transcript. Preparing less history SHALL NOT change the destination, visible content, selection, scrollbar or whether the reader follows new output. Regular mode SHALL continue to leave scrollback to the terminal.

#### Scenario: Jump past messages that have not been displayed

- **WHEN** the reader jumps back through earlier messages for the first time, then returns to the end and repeats the jump
- **THEN** each jump shows the same rows and scrollbar as that host would show without the optimization, including when a message wraps or occupies no rows
- **AND** the displayed rows respond to selection and disclosure at the positions where they appear

#### Scenario: A host can display messages but cannot measure history separately

- **WHEN** the reader moves to the previous prompt on a host that lays out the entire transcript
- **THEN** the native action still reaches the same prompt with the configured message styling and tool controls

### Requirement: Route each Pi-Bolt fullscreen wheel against the displayed transcript

In Pi-Bolt's primary fullscreen transcript, Transcript UI SHALL offer each wheel event to surviving displayed widgets under the pointer, innermost first. A claim or delivery failure ends dispatch. Otherwise Pi scrolls. Transcript UI SHALL respect a custom renderer's mouse handler without guessing child positions. It SHALL NOT delay, combine or replay events, or force layout to route wheel or pointer motion.

#### Scenario: An agent appends output between two wheel events

- **WHEN** the reader scrolls over earlier text and a new message or tool arrives before the second event and the next draw
- **THEN** Pi receives both events in order and applies the second movement from the result of the first, subject to its own acceleration and scroll limits

#### Scenario: A widget survives a result update

- **WHEN** an expanded result redraws its surrounding card or invalidates its layout without replacing the displayed inner widget
- **THEN** the widget can still handle a wheel before repaint, at its displayed coordinates
- **AND** a subsequent wheel it declines goes to Pi, while an event it handled or failed during delivery is not retried

#### Scenario: Measuring an unseen replacement between events

- **WHEN** Pi measures a replacement under the pointer while preparing the first scroll, even if it draws the same text
- **THEN** the replacement cannot receive the next event until displayed
- **AND** after the new screen is drawn the displayed replacement gets first refusal

#### Scenario: Scrolling without changing content

- **WHEN** Pi shows a different part of the same document without redrawing its contents
- **THEN** widgets receive input at their newly displayed positions, including when earlier history was loaded between scrolls

#### Scenario: A custom layout places interactive descendants

- **WHEN** the renderer supplies its own mouse handler
- **THEN** it receives the event as one widget and owns its internal routing
- **AND** if it instead inherits recursive dispatch without a supported layout, Transcript UI skips the unverified descendants and can still offer a wheel to an independent enclosing handler

#### Scenario: Two terminal draws overlap

- **WHEN** another draw begins before the first one finishes
- **THEN** neither draw authorizes transcript actions and the next full repaint can restore routing

### Requirement: Keep Pi-Bolt fullscreen gestures with their original controls

In Pi-Bolt's primary fullscreen transcript, a click SHALL belong to its press and use the displayed geometry and order of surviving controls. Transcript UI headers SHALL request the opposite of the displayed fold state. A compacted row SHALL keep an identifiable native action or restore only the same content. No other control may inherit the click. Preserve native selection, links and click-only controls.

#### Scenario: A preceding tool changes before or after a press

- **WHEN** an earlier row folds in place or through a compacted copy before press or release
- **THEN** the still-displayed header remains clickable at its displayed location while its owner and enclosing controls survive
- **AND** a different control now measured at that location cannot receive the click

#### Scenario: The same header receives two clicks

- **WHEN** the reader clicks a closed header twice without a draw between clicks
- **THEN** the first click opens it and the second asks for the same state without calling the setter again
- **AND** if Pi displays the open header before the second press, the second click closes it

#### Scenario: Another input satisfies the request

- **WHEN** a bulk action has already opened a still-displayed closed member before press or release
- **THEN** the click leaves it open without changing the keyboard or native renderer actions

#### Scenario: A child leaves its region

- **WHEN** a child declines a press, the region takes it and the child disappears before release
- **THEN** the surviving region can receive release but neither the region nor a replacement may take that child's click
- **AND** replacing only a passive label does not prevent the region from completing its click

#### Scenario: Another control takes capture

- **WHEN** a wheel installs a different capture during a component press or pending text selection
- **THEN** the new capture can receive release without inheriting a click or leaving a pending selection
- **AND** a wheel handled without capture does not cancel the gesture

#### Scenario: A callback fails during a selection gesture

- **WHEN** a participant claims or throws on first drag, release or synthetic click
- **THEN** Pi cannot also copy or follow a link for that gesture
- **AND** the next selection remains usable, even when started by the callback

#### Scenario: A copy keeps the same control in place

- **WHEN** Pi replaces a tool with its compacted copy and measures the chat during a scroll before repaint
- **THEN** the first click on the unchanged header works, even if unrelated text has changed

#### Scenario: A compacted copy first appears as a separate row

- **WHEN** Pi adds the copy alongside the original, removes it and then puts it in the original slot before the next draw
- **THEN** the copy cannot take a pending click on the original header or body

#### Scenario: A control moves under a selection press

- **WHEN** a reader presses on text and a redraw moves a tool into that position before release
- **THEN** Pi can finish selection without opening that tool
- **AND** an uninterrupted press and release on the same click-only control still activates it

#### Scenario: The active fullscreen attachment changes

- **WHEN** the presentation is reattached, the transcript is cleared or a new screen replaces the old one
- **THEN** a previous press or earlier screen cannot grant input to a new control
- **AND** a refused mode change keeps the current screen usable

#### Scenario: A native result or Thinking block is compacted

- **WHEN** the reader clicks a displayed native fold region and the same content was compacted before or during the press
- **THEN** the first click requests the displayed tool command once or toggles the corresponding Thinking block
- **AND** an intervening measurement at another width does not change what was displayed

#### Scenario: A compacted row lacks a known action

- **WHEN** the first observation was already compacted or the original point had no transferable action
- **THEN** the click can restore the content but cannot activate a renderer button, an enclosing fold or a newly revealed control
- **AND** a new click after repaint uses the new display

#### Scenario: Content changes during an outstanding click

- **WHEN** a content draw moves the original content away from the pressed document cell or its owner stops exposing it
- **THEN** moving it back does not restore that press's permission
- **AND** an unrelated update or a pan that preserves the content point does not by itself revoke permission

#### Scenario: An unverified layout obscures a click

- **WHEN** custom placement with inherited recursive mouse dispatch leaves the recipient unknown
- **THEN** no transcript action, including an enclosing action or restoration, can use that press, while native text selection and links remain available

#### Scenario: Input overlaps a pending gesture

- **WHEN** a secondary button leaves Pi's primary selection intact
- **THEN** the original selection retains its own click and release
- **AND** when a newer input takes over during dispatch or focus, the older turn cannot overwrite its target, deliver an extra click or clear the newer selection

### Requirement: Preserve the host’s whole-transcript search

Where the host offers whole-transcript search, Transcript UI SHALL preserve its results for the current rendered transcript, including offscreen rows. Match count, order, selection, highlighting and navigation SHALL agree with the host’s own search on that presentation. If the extension cannot do this for the entire search, it SHALL leave the operation to the host.

#### Scenario: The only match lies outside the initial view

- **WHEN** a reader searches for text that appears only in an earlier displayed message beyond the current viewport
- **THEN** the host reports the match and can reveal it with the correct cells highlighted
- **AND** text present only in a hidden tool body does not add a match

#### Scenario: Search results change while reading

- **WHEN** the reader edits the query or the host refreshes a search after wrapping, folding or updating a message
- **THEN** the count and current result follow the host’s rules for the new display
- **AND** next and previous visit the same occurrences, including repeated matches on one line

#### Scenario: Only the host can search its live transcript

- **WHEN** the host exposes only a visible frame or keeps its main screen in another process without a compatible search interface
- **THEN** the reader keeps the host’s own controls and results without an extra search view
- **AND** independently supported transcript features remain available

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

#### Scenario: A Markdown decorator changes how prose or thinking is drawn

- **WHEN** a compatible reply keeps its native block structure and controls while a renderer decorates its Markdown
- **THEN** the blank row is determined from the displayed blocks, without duplicating spacing or changing the decorator's output

#### Scenario: Pi renders a reply in a windowed transcript

- **WHEN** a compatible host paints a reply in a windowed view
- **THEN** prose and following visible thinking are separated by the same blank row as in a full-document view

### Requirement: Apply transcript appearances to tool groups

Classic SHALL keep its disclosure markers. Alternate appearances SHALL style existing groups in the transcript and among Code siblings without changing group membership, renderer-owned bodies, or disclosure targets. All appearances SHALL use the same evidenced counts, metrics, user headings and status with the same resolved caption format and available width.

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

- **WHEN** a completed exploration group contains a search and two reads and the caption format follows the Claude-like row style
- **THEN** its heading shows "1 search, 2 reads" when it fits
- **AND** explicitly choosing Activity changes its wording without changing its marker or disclosure

### Requirement: Style existing individual tool call summaries

Tool row style SHALL apply to existing tool calls, including Code activities, without changing arguments, grouping, disclosure or renderer-owned bodies. A profile's caption format SHALL determine Activity or Call wording independently of visual styling and available width. Folded member previews SHALL use the same format as the individual calls.

#### Scenario: Expand a Codex-like tool summary

- **WHEN** a tool summary uses Codex-like row styling
- **THEN** its heading uses the same bullet when folded or expanded, subject to the available width

#### Scenario: Style a settled shell call

- **WHEN** a shell call has an admitted command target
- **THEN** Activity uses an action and Call uses a fixed name with its target in parentheses when the target fits
- **AND** changing the style does not rerun the call or replace its expanded body

### Requirement: Limit status color to the selected part of a tool summary

Failed tool captions SHALL use the theme's error color on the selected marker, name or action, and arguments. Purpose, auxiliary Code output and native bodies SHALL retain their styling. A compact row SHALL NOT append an individual error status phrase; a narrow row MAY use a short failure indicator.

#### Scenario: Use the row style's default

- **WHEN** the user leaves Error highlight on Style default
- **THEN** Classic keeps its full-caption failure color and subdued purpose
- **AND** Codex-like and Claude-like color the marker and the action or call name only

#### Scenario: Load an existing explicit highlight

- **WHEN** a saved setting uses `marker-and-text` or `whole-summary`
- **THEN** it colors the marker and action or the full caption with subdued purpose, respectively

#### Scenario: Change emphasis without changing the call's shape

- **WHEN** the user selects only icon and tool name for a Claude-like failed call
- **THEN** its marker and name use the theme's error color, arguments keep their usual color, and its call shape is retained

#### Scenario: Keep a narrow failure visible without using color

- **WHEN** the selected highlight contains no parts and the caption is too narrow for the tool name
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

#### Scenario: Reload after an in-place update

- **WHEN** a user updates the package at the same path and successfully runs /reload in the same Pi process
- **THEN** /transcript-ui and /transcript-ui help show the newly loaded version

### Requirement: Present automatic shell output without a tool call

A recognized shell completion notice SHALL use the same received or empty output wording as an output check, preserve session counts and adverse or unknown exit status, and remain a notice outside tool groups and call counts.

#### Scenario: Two shell sessions complete together

- **WHEN** a notice reports new output from one session and an unsuccessful exit for another
- **THEN** the folded receipt reports two sessions and one failure without adding a poll

### Requirement: Use the same transcript facts across views and actions

Transcript UI SHALL make the same decisions and transitions from equal normalized facts and inputs, including during recovery. Distinguish presence, value and fitness for each use. Missing facts affect only dependent decisions. Pi updates, invalidations and session changes SHALL refresh affected cards and groups. Process changes reported during paint on the next draw, without an exit scan. Unreported changes are unsupported; the next relevant update or reload brings the display back in sync.

#### Scenario: A request has more than one source

- **WHEN** a request position appears in an attempt, whether or not the tool runs
- **THEN** a live delivery and its record identify one call only with a verified link. A display cannot borrow a request, result or failure by ID
- **AND** one-time evidence retains the facts needed within its lifetime, including for calls in folded groups
- **AND** omission from an update, confirmed absence, unavailable evidence and a confirmed value (including zero) remain distinct

#### Scenario: A new arrangement differs from the last draw

- **WHEN** arranging the transcript would change the displayed targets or their groups
- **THEN** disclosure and navigation choices follow verified display continuity, not call IDs. Committing the arrangement does not replace the last painted controls
- **AND** an interrupted publication cannot undo a real delivery, withdrawal or user choice

#### Scenario: A session or card changes through Pi

- **WHEN** Pi appends a record, changes branches, compacts or reloads the session, or reports a card update or invalidation
- **THEN** all affected readers follow the current session and card state, even if Pi reused the object
- **AND** an update to one display also refreshes the other displays of that call. An unmounted record can affect an earlier call, including a late reply or a competing claim
- **AND** the selected control must still belong to the displayed call. Changing a fold, including with Ctrl+O, does not itself report new content

#### Scenario: The mounted transcript changes

- **WHEN** Pi adds, removes or replaces a row, rebuilds the chat, or changes the identity or length of a list holding transcript rows
- **THEN** the next successful layout reflects the complete order, including offscreen rows. An insertion before a streaming reply need not pass through the usual append hook
- **AND** moving a window across a row does not retire that row or transfer its controls

#### Scenario: A copy is updated during a shared read

- **WHEN** Pi reports a change to one display after another display has started reading the same call
- **THEN** neither display can reuse the earlier answer as confirmation of that update. The next successful read reflects the change, even if a height check intervenes
- **AND** a shared call ID can trigger a refresh but cannot transfer execution evidence or disclosure choices between displays

#### Scenario: Pi measures the transcript after an update

- **WHEN** Pi reports a change and asks for the height of the transcript before drawing it
- **THEN** Transcript UI applies the pending change once and measures the same rows and groups the next draw will use, given the same width and no further changes
- **AND** measuring does not change disclosure, grouping or selection. Updates reported during measurement take effect on the next draw

#### Scenario: One command text has different uses

- **WHEN** only a provisional first line is available for a live, identified launch
- **THEN** it can appear in that call's preview but cannot establish a shared target, an omitted option or a saved command
- **AND** confirmation of an empty command displaces the preview without removing the launch from its group

#### Scenario: A branch switch changes the active declarations

- **WHEN** the new branch includes an earlier declaration but not the later update that replaced it on the previous branch
- **THEN** the earlier declaration governs subsequent calls on the new branch without reinterpreting its original record or consulting today's registry

#### Scenario: A captured request has nested values

- **WHEN** the host changes a nested value on a detached dispatch or display copy, leaving the accepted request and active record unchanged
- **THEN** it cannot change that occurrence's meaning, just as replacing the whole copy cannot
- **AND** when Pi reports an update to an object shared with the active record, readers use the current value from that record

#### Scenario: Two cards show one recorded call

- **WHEN** two cards show the same recorded call and either receives an argument or result update on a shared object, even before its first draw
- **THEN** the next display and menu use the current contribution for both cards and count it once in their group
- **AND** abandoning a read does not consume a pending refresh

#### Scenario: A new record affects an earlier call

- **WHEN** a later message handler replaces a result before Pi appends it
- **THEN** the saved result takes precedence over the provisional delivery
- **AND** an append that makes a Code match ambiguous withdraws its authority even if the competing record has no mounted card

#### Scenario: A late replacement reaches storage after Pi updated the ordinary card

- **WHEN** a `message_end` handler replaces a tool result after the ordinary card received the execution result
- **THEN** summaries and totals use the linked saved result, while Pi retains control of the expanded body
- **AND** Transcript UI does not inject the replacement into that card. The body may still show the earlier result until Pi rebuilds the chat. Code parent settlement follows its own rules

#### Scenario: A live edit loses its target

- **WHEN** Pi reports a change to a live edit's target, the transcript is read, and Pi then reports removal of the target before the next read
- **THEN** the edit and its views show the new target on the first read and no target on the second
- **AND** the call still counts as an edit if its declaration establishes the operation

#### Scenario: An update says nothing about the request

- **WHEN** a call with a verified target receives a result update that omits request details
- **THEN** the normalized target remains available to the row, its group and subsequent updates
- **AND** replacing the authoritative request with one that lacks a target clears that target everywhere

#### Scenario: A call changes between observations

- **WHEN** Pi updates a live card and the middle call in a run no longer qualifies for grouping
- **THEN** the next navigation or display uses the same membership for the row, group caption, preview and controls, even if the previous group was folded

#### Scenario: A hidden Code child or its parent changes

- **WHEN** a live child changes while hidden, Pi reports a change to its completed parent or a new record makes the parent ineligible for a separate presentation before the next draw
- **THEN** the next read of a label, slot, group or action reflects the same updated calls and presentation options
- **AND** opening a detail or recovering from a failed renderer does not restore a withdrawn request, output or control

#### Scenario: A reply changes from tool-only to visible content

- **WHEN** Pi updates a completed reply that bridged two tool calls to show prose and a thinking block
- **THEN** the reply separates the calls, and spacing, measurement and thinking controls use the same block order
- **AND** a measurement alone does not replace the displayed click targets

#### Scenario: Groups merge and split outside the window

- **WHEN** prose separates an open group and a folded group with the same grouping key, Pi updates the reply to contain only tool calls for one draw and restores the prose for the next
- **THEN** the merged group inherits the open state and both resulting groups are open, whether those groups were on screen or not
- **AND** revealing the second group offers a close action; a press on its former header cannot act on the new one

#### Scenario: A renderer changes another member during a draw

- **WHEN** three Reads each contribute one line and, on the draw for a new result, rendering the first body adds a line to the last result and invalidates that card after the heading was drawn
- **THEN** the next draw shows four lines in total and two for the last Read without regrouping or requiring user input

#### Scenario: Pi combines a correction with new work

- **WHEN** Pi delivers another Read while a correction is pending, and rendering the new body in the combined draw reports another change to a total
- **THEN** the first total is corrected in the combined draw and the second is corrected without further input
- **AND** a height check between the request and the draw does not cancel the redraw

#### Scenario: A renderer changes the result on every draw

- **WHEN** rendering the correction changes and invalidates a result again with no new user command or independent update from Pi
- **THEN** Transcript UI does not request another correction for that renderer’s own feedback or a request to draw
- **AND** withdrawn controls stop working immediately and the next independent read uses the latest facts

#### Scenario: A bulk command loses a target

- **WHEN** handling one output during bulk expansion retires a later output X and Y takes its place
- **THEN** Transcript UI does not forward X’s command to Y or repeat the first delivery
- **AND** if Pi directly assigns expansion to Y during its traversal, Y receives that assignment once

#### Scenario: The display and current disclosure differ

- **WHEN** a previously painted Transcript UI header control is clicked after the same owner's state has changed
- **THEN** the requested state is the opposite of the displayed state, and no replacement control inherits the click

#### Scenario: Ordinary notices and checkpoints

- **WHEN** an ordinary notice or a compaction checkpoint separates tool calls
- **THEN** each uses its own folded title, follows notice spacing and stays outside tool counts and navigation
- **AND** changing the current route can update a checkpoint warning without opening the notice or altering its details
- **AND** after switching to an incompatible route, an active provider-native checkpoint with no portable summary warns while an otherwise identical checkpoint with a portable summary does not; title roles and links stay the same
