# Code invocation presentation

## Purpose

Present activity and output from supported code invocations consistently while preserving the distinction between actual calls, retained previews and script output.

## Requirements

### Requirement: Confirm competing Code owners before discarding execution evidence

Notification of another card alone SHALL NOT end the link between a completed execution and its recording. A confirmed mount conflict SHALL retire dependent child bodies, measurements and controls for every affected owner. Restoring uniqueness SHALL permit fresh verification of the recording, not reuse of discarded execution evidence.

#### Scenario: A second card disappears before the next check

- **WHEN** a completed, linked Code card briefly shares its ID with a second card, but no ownership check sees both together
- **THEN** the original can still use its verified child results

#### Scenario: Two displays claim one recording

- **WHEN** a mount check confirms that two cards claim the same recorded invocation
- **THEN** both Separate layouts drop the execution-only child body, line count and duration, and stop routing input to that body
- **AND** once the original card is unique, independently verified recorded details remain available
- **AND** the same recording may retain Script output sections already verified against its unchanged content and framing

#### Scenario: A native invocation has no recording yet

- **WHEN** a check finds two eligible partial native Code cards for the same execution before either has acquired it
- **THEN** neither can later claim that execution’s child results, even if only one remains
- **AND** a completed Read with the same ID would not have competed for that native execution

#### Scenario: A competing partial card arrives after the first binding

- **WHEN** the initial binding check for a second partial native Code card confirms a conflict with the card already showing that execution’s child results
- **THEN** the original card stops showing execution-only child details immediately, even if its slot is drawn before the next transcript refresh

### Requirement: Project verified Code scopes as tool activity

In Separate (flat), a supported Code scope with a confirmed delivery outcome (including a top-level yield with verified completed children) and nonempty, verifiably ordered activity SHALL publish its verified calls regardless of success. A scope that cannot be replaced SHALL stay inspectable. A replaced script's outcome SHALL NOT add a tool call or change call order, grouping, nesting or tool failure counts.

#### Scenario: Show known nested activity

- **WHEN** an eligible Code scope contains another eligible Code scope
- **THEN** each verified descendant tool is presented once in the evidenced order, without duplicating either replaced parent as a call
- **AND** an unavailable child result does not by itself suppress a verified call

#### Scenario: Keep an unresolved scope visible

- **WHEN** a scope is pending, terminated, empty, opaque, protected, nested and yielded, or its sequence or own outcome cannot be established
- **THEN** it remains a separate row with the available outcome and inspection; its unpromoted descendants do not also appear as peer rows

#### Scenario: Keep verified activity flat when a script fails

- **WHEN** a root or nested script with verified activity fails, including after successful child calls
- **THEN** its verified calls keep their flat order, depth and grouping
- **AND** the tool summary reports only failures of its member calls
- **AND** Call & script output set to Hide omits script disclosures for replaced scopes, not tool failures or retained Code rows

#### Scenario: A retained scope cannot be placed without losing order

- **WHEN** a retained nested scope overlaps sibling activity and a single retained row would conceal an intervening call
- **THEN** the enclosing scope stays intact rather than reordering calls or joining across the hidden activity

#### Scenario: Change back to a detail layout

- **WHEN** the user switches from Separate (flat) to Separate (nested) or Original
- **THEN** the selected layout shows the available Code details without executing the call again

#### Scenario: Open script details in a flat group

- **WHEN** Call & script output is Show and the current publication supplies details for a replaced scope
- **THEN** the details are available under a separate disclosure, once at the scope's last member, inside its group if applicable; a resumed delivery with calls but no new output needs no extra disclosure
- **AND** folding that tool group hides both its members and the script disclosures they anchor
- **AND** showing or expanding the details does not add a call or change membership

#### Scenario: Distinguish nested scripts by call path

- **WHEN** Show offers details for multiple nested scopes, including those that share a tool name
- **THEN** each nested disclosure identifies its own path of one-based direct call positions from the outer script
- **AND** each disclosure reflects only that scope's outcome and opens its available result, without opening or relabeling other calls
- **AND** a successful intermediate script remains part of the path without being shown as failed

#### Scenario: Hide script sections when child calls cannot be identified

- **WHEN** Call & script output is Hide and the separate layout has no identified child calls to show for a script launch
- **THEN** the invocation stays one tool row with the selected renderer available on expansion
- **AND** missing call evidence is not presented as proof of zero calls

#### Scenario: A child tool is running before Pi supplies its final identity

- **WHEN** an admitted Code scope reports a running child tool but cannot yet identify its completed call
- **THEN** the scope retains the available nested activity rather than joining the atomic execution group
- **AND** the pending child is not promoted as a verified call

### Requirement: Use available evidence when flattening Code

Separate (flat) SHALL use only current, linked evidence for each scope, subject to the completed-summary exception below. When Pi rebuilds the transcript from saved evidence, including on reopening, branch changes or compaction, it MAY show fewer promoted calls or different groups than before. Missing script outcomes SHALL NOT be inferred from successful child calls or a generic recorded tool status. Missing bodies SHALL use existing preview or status behavior.

#### Scenario: A saved nested scope lacks its own script outcome

- **WHEN** a rebuilt invocation has a nested exec record but does not establish the exec cell's own outcome
- **THEN** that scope is retained and the adjacent group does not cross it
- **AND** its recorded descendants are not promoted a second time

#### Scenario: A saved nested scope retains its own script result

- **WHEN** the saved outer delivery links an inner script's own final result and its direct calls match the recorded sequence
- **THEN** the inner scope can contribute those calls and its confirmed outcome without a live observation
- **AND** only retained content or separately verified renderer evidence is used for its details

#### Scenario: An enclosing delivery omits a nested script’s result

- **WHEN** live evidence confirms the inner script and its calls but an enclosing result omits its output
- **THEN** the verified calls can stay visible and Show can still report the script failure
- **AND** opening that failure does not recover content omitted by the enclosing delivery

#### Scenario: A saved tool call lacks a renderer result

- **WHEN** a saved delivery establishes the scope and a child's place in it but not the child's renderer result
- **THEN** the call can participate in grouping using its available facts, and inspection uses supported recorded content or status

#### Scenario: Linked evidence changes

- **WHEN** Pi reports a replacement or withdrawal of an admitted record, a check detects its loss or it is no longer uniquely bound to the current invocation
- **THEN** its contribution and group membership reflect the current evidence before the next draw or navigation read
- **AND** a withdrawn result does not reappear through a stale body or control

#### Scenario: A completed yield has a pending preview

- **WHEN** a delivered list establishes the child calls and their outcomes but a later wait can still supply or dispute a preview
- **THEN** the original delivery determines the folded counts, status and measurements even while the cell continues
- **AND** opening the child uses the currently verified preview. A change to the evidence required to admit a wait itself also requires checking that wait’s contribution again

#### Scenario: A child has a request but no verified reply

- **WHEN** the recorded child has a verified request but its reply is missing
- **THEN** the request can still supply the call renderer. The missing reply cannot supply a result body or control
- **AND** the recorded child can establish its own tool status, error or requested changes even without a reply. A recorded tool status alone does not establish a script or process outcome

### Requirement: Give supported code invocations one layout

Separate (nested) and retained flat Code cards SHALL host identified calls where supported. Show SHALL offer separately foldable Call and Script output sections where available; Hide SHALL omit them without moving calls. Closing the parent SHALL preserve child choices. Call SHALL preserve the full selected component, controls and code visibility policy. Bulk expansion and collapse SHALL address each output in the active scope once, even when folded or not yet drawn.

#### Scenario: Change the heading layout

- **WHEN** the user switches to Separate (flat) and an invocation stays inside its Code card with separate sections
- **THEN** the section headings retain the nested inset, in addition to any group or output-member indentation, without adding indentation to the expanded bodies

#### Scenario: Use Pi's bulk output control

- **WHEN** Pi expands or collapses all output
- **THEN** the parent, independent sections and hosted bodies receive normal expansion, and newly available items use Pi's current default; the action does not activate renderer-local controls

#### Scenario: The selected Call component includes result content

- **WHEN** the selected renderer includes result content in its Call component
- **THEN** the nested detail layout keeps that component intact and derives Script output separately; Original can show the whole selected renderer as one card

#### Scenario: Bulk expansion addresses a Code scope

- **WHEN** Pi applies bulk expansion to a mounted Code scope
- **THEN** the original parent expands even when replaced in Separate (flat), so it is open on return to Original
- **AND** Separate (nested) and retained separate cards also expand their independent sections, hosted calls and groups, including folded or not yet drawn items
- **AND** Separate (flat) expands promoted outputs and their available script details and opens their containing groups, without creating another parent row
- **AND** bulk collapse closes those outputs without folding group headers

#### Scenario: Assign expansion before the first draw

- **WHEN** the host assigns expansion to the mounted Code slot before its first draw, including on a standalone attachment without Pi's global command
- **THEN** it addresses the same scope as after a draw with the same available outputs and layout
- **AND** a deferred body uses the choice already made for its output, while an output that first becomes available later takes the current default
- **AND** assigning the original card directly still affects only that card

#### Scenario: A mounted card becomes a Code scope

- **WHEN** a result or branch match establishes a separate Code scope after insertion, without replacing or drawing the card
- **THEN** the next assignment to the same slot reaches the scope's currently eligible outputs
- **AND** an earlier assignment to that slot while it addressed only the parent does not carry over to new children
- **AND** if the card loses that scope, the slot again addresses only the parent and old controls cannot act on the former children
- **AND** replacing the mount retires the old slot even if the replacement shows the same call

#### Scenario: Opening a parent and expanding its scope are different actions

- **WHEN** the user opens just the parent, or Pi assigns an expansion value to the native parent alone
- **THEN** the child and section choices do not change
- **AND** bulk actions in Original address only the original card; returning to a separate layout restores surviving independent choices

#### Scenario: Hidden and folded sections

- **WHEN** Pi changes bulk expansion with Call & script output set to Hide
- **THEN** surviving sections omitted by Hide keep their choices when Show returns, unlike folded sections addressed while shown

### Requirement: Admit only supported invocations

Independent items SHALL require a supported invocation, unambiguous activity linkage and a usable separate Call renderer. A compatible exec declaration MAY identify the action before a result. Child counts, sections and script-specific outcomes SHALL still require admitted execution evidence. Opaque, protected, pending and ambiguously linked deliveries SHALL retain their original expanded bodies. Original SHALL keep the whole selected renderer without output formatting.

#### Scenario: A recognized invocation cannot be projected

- **WHEN** a recognized saved invocation lacks a usable Call renderer or its projection fails
- **THEN** the body uses the whole selected renderer, preserving its outer fold and recognized Code summary; a body fallback does not imply execution failure

#### Scenario: Choose Original instead of independent items

- **WHEN** the user changes the Codemode layout
- **THEN** Original changes the expanded body, keeps the same Code summary without a fallback marker, and preserves the selected renderer's state while its parent component survives

#### Scenario: A grouping or recognition rule does not select a layout

- **WHEN** an eligible code invocation is excluded from grouping, or a delivery is not recognized as a code invocation
- **THEN** grouping exclusion does not select Original, and an unrecognized delivery can stay an ordinary row without a fallback marker

#### Scenario: A saved exec includes descendants not linked to script activity

- **WHEN** the saved delivery cannot unambiguously link its recorded descendants to its script activity
- **THEN** the extension keeps the original aggregate instead of assigning the descendants to independent activity rows

#### Scenario: A script yields

- **WHEN** a compatible exec delivery records a yielded cell
- **THEN** its row describes that delivery; it does not indicate whether the cell is still running, and later waits do not update its activity

#### Scenario: Saved exec uses different status text

- **WHEN** a supported delivery has valid structured status and corresponding blocks but different wording
- **THEN** it is interpreted without matching the wording; unsupported combinations or missing required blocks still keep original presentation

### Requirement: Follow the matched recorded exec result

Independent items for an unambiguously identified exec invocation SHALL follow the supported result saved on the active branch. Observed changes to that same record SHALL replace its projected facts; missing or ambiguous records SHALL withdraw the projection. Original SHALL leave Pi's native card unchanged.

#### Scenario: A compatible result changes before its first save

- **WHEN** a result changes before saving and the recorded result can be linked to the mounted invocation
- **THEN** the mounted row and a rebuilt transcript use the same saved facts and Script output; only independently verified child results can use native child renderers

#### Scenario: The active record is revised or withdrawn

- **WHEN** an observed reconciliation finds a change to the same active-branch record, or its association is no longer unique
- **THEN** the row and group use the current supported record or withdraw its facts; no child body is restored from withdrawn execution evidence

#### Scenario: The mounted parent changes before the first frame

- **WHEN** an exec result is observed or settled before drawing and the original card has been replaced or the mounted ID is ambiguous
- **THEN** the extension does not claim that delivery for the original card or prepare a child renderer from the unverified execution evidence
- **AND** a subsequent unique card can show an independently matched saved result without borrowing the discarded execution evidence

### Requirement: Count only recorded activity

Activity SHALL follow recorded order. Counts SHALL distinguish absent, empty and potentially partial lists. For known membership, retained Code headings SHALL count direct children by activity and include unknown kinds as other recorded calls. Uncertain membership or limited width allows a recorded total instead. Child and parent status SHALL remain separate. Every retained row and its group SHALL use the same admitted Code facts and omit output-line totals.

#### Scenario: A script handles a child error

- **WHEN** the parent succeeds despite a child error
- **THEN** the child failure remains identified as a child outcome without marking the parent failed
- **AND** unconfirmed children of a finished parent do not become successful or stay running

#### Scenario: Recorded activity has different coverage

- **WHEN** a complete record contains no children
- **THEN** the caption can say "no tool calls"
- **AND** an absent record supplies no count, while a list that may omit calls identifies its count as recorded only

#### Scenario: Child requests have known operations

- **WHEN** the retained record supports the same operations that would be recognized for individual calls
- **THEN** the heading can describe them with the same counted units, such as "2 reads, 1 command"

#### Scenario: Count parents and children separately

- **WHEN** recorded children qualify for grouping within a code invocation
- **THEN** they may group there, while a top-level group counts any retained parent invocation once as a script; a parent replaced in Separate (flat) is not also counted
- **AND** neither layout predicts calls from script source or decomposes arbitrary batch tools

#### Scenario: A saved source becomes available or is withdrawn

- **WHEN** a result is admitted or withdrawn with no further update of the tool component
- **THEN** the compact row and any containing group use the same current source

#### Scenario: Only argument values are missing

- **WHEN** Pi marks a record incomplete but all five direct command calls are accounted for and only argument details are missing
- **THEN** at sufficient width the retained heading and an eligible flat group both count five commands
- **AND** this holds whether one long request or the total size of earlier requests caused the omission

#### Scenario: The same short request fits only one recording

- **WHEN** Pi records five fixed launches twice and the short fifth request includes an undeclared option
- **AND** only the size of earlier arguments changes, leaving room for that request in one recording but not the other
- **THEN** the retained heading and an eligible flat group count five commands in both recordings
- **AND** with the same reported outcomes they count the same failures; a target still requires an independently available command value

#### Scenario: There could be additional calls

- **WHEN** the recorder reaches its call limit with an incomplete record, or cannot account for a gap in the sequence
- **THEN** without independent evidence of membership the scope is not flattened and any available count describes only recorded calls

#### Scenario: A known call has an unknown operation

- **WHEN** a recorded call lacks enough information to identify the operation
- **THEN** the call contributes once to the recorded total, without taking its neighbor’s operation or the parent’s status
- **AND** a wide heading for a known list containing one read, one command and one unclassified call can show “1 read, 1 command, 1 other recorded call”

#### Scenario: An omitted selector affects only its own child

- **WHEN** two direct calls in an exact inventory lack arguments, one declaration fixes a launch and the other allows inspection or launch
- **THEN** the heading counts one command and one other recorded call, even if both traces show command text
- **AND** in an otherwise identical recording where both declarations fix a launch, the heading counts two commands, still without access to either request

### Requirement: Retain verified child renderers

Both Separate layouts SHALL retain Pi’s selected bodies and controls in place while the start and final result match the current parent, tool name and call ID. An exec trace SHALL confirm the full result. Missing or altered results SHALL NOT be reconstructed. A linked retained exec request alone SHALL support Pi’s call renderer; the saved reply remains a preview. Uncertainty SHALL withhold only dependent uses. After a confirmed change or withdrawal, restoring a result SHALL NOT revive it.

#### Scenario: Open nested apply_patch with Tool Views installed

- **WHEN** a verified child is opened and Pi's selected renderer, such as Tool Views for apply_patch, supplies a diff in the call body
- **THEN** the diff stays in that child's call body alongside its native result, separate from the parent Code Call section

#### Scenario: A large reply competes with a smaller child call

- **WHEN** a sibling’s large result leaves too little room for a smaller request and reply that would fit in its place
- **THEN** the smaller call can still use its selected renderer when the delivery confirms it, even if Pi omitted the arguments from the recording
- **AND** a sibling without other verified evidence falls back to its recorded request, preview or status without reconstructing a result from the trace

#### Scenario: Expand a native tool result beside a large request

- **WHEN** a mounted native Codemode invocation has verified direct tool results and Separate (flat) promotes the calls from that same delivery
- **THEN** expanding the calls keeps their available bodies together, including image occurrences and request details, even when copying all the results would exceed the capture limit
- **AND** a replacement delivery cannot borrow the original flat observation by reusing call IDs

#### Scenario: An inner exec result does not fit

- **WHEN** the observed inner exec result cannot be retained initially or is displaced later, but the current delivery still confirms the scope, request and outcome
- **THEN** separately verified children keep their renderers and controls in the flat layout
- **AND** that scope link alone cannot supply the script body or replace missing child evidence

#### Scenario: A child trace is unreadable at first save

- **WHEN** a mounted exec reaches its first settlement with a malformed or unreadable child trace or output framing
- **THEN** if the parent delivery can be verified independently, it keeps its match and a later successful check can use the surviving live evidence
- **AND** if the parent itself could not be linked by that settlement, a later record cannot recover that execution’s live bodies

#### Scenario: The original body evidence could not be retained

- **WHEN** the parent could not be bound, a retention limit was reached, or the original child evidence is otherwise unavailable
- **THEN** the child can show saved evidence or status without a renderer body

#### Scenario: Saved output is not equivalent to the observed child result

- **WHEN** the saved exec delivery redacts a result or shifts a child's image to Script output
- **THEN** the child uses only the retained request, saved preview or status; it does not reuse the wider same-session result
- **AND** a delivery that omits a structured report cannot confirm the full result unless that report exactly repeats the delivered text or the image and its note

#### Scenario: Reopen a saved patch without the original renderer result

- **WHEN** a saved child links a complete patch request and a usable call renderer is available
- **THEN** its expansion can display the request diff and any saved reply independently
- **AND** missing result data does not prevent request rendering or become evidence of an applied diff

#### Scenario: Native codemode replaces the recorded result

- **WHEN** a final replacement removes, renames or reorders children
- **THEN** activity and output reflect the replacement, surviving children keep renderer state through reorder, and removed or renamed child bodies cannot reappear from discarded results
- **AND** a different child at the same position does not inherit the previous child's disclosure choice or pending click

#### Scenario: A recorded call survives a final revision

- **WHEN** the same uniquely identified child with the same tool name remains in a native invocation but its argument preview or position changes
- **THEN** its disclosure follows the child even without a retained result
- **AND** keeping that choice does not authorize a renderer body or revive a removed call

#### Scenario: A corrected request returns to its original arguments

- **WHEN** a Read started with `a.txt` and a draw or completed refresh accepts `b.txt` for the same call
- **THEN** the call keeps its disclosure. The correction alone does not discard the original request, its paired result or dependent live evidence, but none can serve `b.txt`
- **AND** if the complete original request explicitly returns and all supporting evidence still matches, the original pair is usable again, including after a layout switch
- **AND** neither waiting for agreement nor regaining it extends retention or revives a withdrawn result

#### Scenario: A size omission follows explicit arguments

- **WHEN** a recording initially accounts for omitting a verified live request, then a draw or completed refresh accepts explicit arguments and the recording again omits them for size
- **THEN** the omission alone does not discard the live request or result. Neither is usable until the original arguments explicitly match again, even at the same byte count
- **AND** this holds whether the explicit arguments matched the start or corrected it, including for a folded child of a script that cannot be flattened

#### Scenario: A different request appears only in an interrupted read

- **WHEN** the live request `a` is verified despite a size omission, an abandoned read alone sees `b` in the record, and the omission returns without any other change
- **THEN** that read cannot use `a` for `b`, but the next read can still verify and use `a` without explicit recorded arguments

#### Scenario: A recorded request is withdrawn

- **WHEN** the arguments of a uniquely matched call are deleted from its recorded row without an accounted omission
- **THEN** the live request, its result and any live bodies that rely on that request are withdrawn immediately
- **AND** restoring equal arguments cannot revive them, but a newly verified saved exec request can support its own call renderer
- **AND** the call and its disclosure survive while membership is established independently

#### Scenario: A native child is missing only from the recorder

- **WHEN** the final direct list still identifies a native child but the linked recording has no row for it
- **THEN** a call for which no explicit recorded arguments were ever accepted can still use its independently verified live request, including beyond the recording limit
- **AND** if explicit arguments were previously accepted, absence from a list that may omit calls withholds the request for now; confirmed absence from a complete inventory or deletion of the recorder itself withdraws it
- **AND** an unreadable list cannot establish deletion

#### Scenario: A child body fails to display

- **WHEN** an isolated child's renderer cannot construct or display its body
- **THEN** its row tries Pi's generic display of the same current original request and result when available, or shows supported retained details or status if it cannot display a body
- **AND** if no renderer can display the body, the row shows the recorded tool status and a supported requested diff whenever it can verify each one. A change to the argument preview alone cannot hide the status
- **AND** if only the recorded outcome of the child or an enclosing call changes, a verified requested diff remains visible but cannot authorize a conflicting result
- **AND** if only the recorded diagnostic, duration or cost changes before display, the row withholds the stale field and keeps the verified status and remaining details
- **AND** if a saved preview fails verification before display, the next draw that can verify it for the same request and result tries the preview without rerunning the failed tool renderers. The same renderer fallback applies when Pi measures the row
- **AND** other activity, existing disclosure choices and Script output remain available without changing the call's execution status
- **AND** the failed body does not retry on every frame or regain control through an old callback; shared invocation failures still use Original

#### Scenario: Revised Script output inserts a section

- **WHEN** revised Script output places a different section at a previously displayed position, even with the same printed number
- **THEN** that section does not inherit the former section's open state or pending click

#### Scenario: Recheck Script output before a click finishes

- **WHEN** Pi delivers the same Script output again, whether combined, a single return value or multiple sections
- **THEN** each section keeps its open or closed state, and a pending click controls the same visible section whether or not Pi has redrawn it
- **AND** if Pi replaces the output instead, even a single replacement does not inherit the old section's open state or pending click

#### Scenario: Pi rechecks a mounted saved Code invocation

- **WHEN** a branch or compaction event rechecks the same saved exec entry on the same mounted card in Separate (nested)
- **THEN** Call, surviving child calls and unchanged Script output keep their independent open or closed states
- **AND** a child whose retained request and result still match the saved delivery keeps its selected renderer and local controls
- **AND** measuring that expanded child at a new width uses the renderer’s current state, including details opened inside the body
- **AND** if that evidence no longer matches, only the current saved request, preview or status can supply the child body

#### Scenario: Only the tool outcome conflicts

- **WHEN** the recorded outcome of a native or saved child conflicts with the original final tool outcome or an explicit tool result flag, but its result value is unchanged
- **THEN** the result, its measurements and controls are unavailable for that use; the verified request survives
- **AND** the conflict alone does not retire the result. A fresh match restores access if all other evidence still holds. An absent error flag alone does not assert success

#### Scenario: A saved result changes while its body is unavailable

- **WHEN** a uniquely linked settled trace confirms a changed, shortened or removed result while a different request is current, the request cannot be checked or tool outcomes disagree
- **THEN** the original result is lost even if both the original request and result later return
- **AND** an incomplete comparison does not prove removal. A malformed value such as `null` or a missing field in an object marked `trace_truncated` leaves that evidence unknown. A `preview` flag alone does not identify a changed result. Withhold only dependent uses and keep verified siblings
- **AND** a failed diagnostic read cannot hide explicit removal. A clipped object still differs from a scalar or an array. A readable change to one field still counts when another cannot be read

#### Scenario: Tool data shares a name with a delivery marker

- **WHEN** an ordinary tool returns metadata such as `notification` or `trace_truncated` and the saved result matches it in full
- **THEN** the field name alone does not disqualify the selected renderer in either Separate layout
- **AND** restrictions on Code deliveries and newly added delivery markers still apply. A tool’s own `notification` field cannot cancel a `deliveryPending` marker added later

#### Scenario: Only the saved diagnostic changes

- **WHEN** only the saved diagnostic text changes, without a new provider failure or any change to the tool outcome or full result
- **THEN** the change neither resets nor disqualifies the active result renderer, even when the result contains no text
- **AND** the next saved preview uses the current diagnostic without adding it to the original result

#### Scenario: A result control disappears during a press

- **WHEN** a refresh removes access to a pressed child body or a draw drops it before release
- **THEN** the click cannot reach that body even if it returns before release; a surviving header keeps its own gesture
- **AND** a confirmed loss or access restriction prevents further delivery immediately

#### Scenario: Promote a verified saved child to a flat row

- **WHEN** Separate (flat) shows a child verified for the same mounted exec, even after a layout change or an equivalent copy of the recorded calls
- **THEN** the row offers the selected call and result renderers without re-executing the tool
- **AND** rechecking the same saved entry preserves the visible renderer and its local controls while the request and result still match
- **AND** once a check confirms a change or withdrawal, that result loses its renderer without affecting verified siblings, even if the old value later returns

#### Scenario: Pi replaces the saved result of a mounted exec

- **WHEN** Pi saves or rechecks the same linked entry with a new copy of the content, details or recorded calls
- **THEN** Separate (flat) uses the current saved values and keeps controls for calls whose evidence still matches

#### Scenario: Recheck a saved exec that calls another exec

- **WHEN** Separate (flat) shows tools from both scripts and one result inside the inner script changes
- **THEN** the other tools keep their verified bodies and controls, whether the inner or outer script called them
- **AND** if the inner request no longer matches, its tools lose their verified bodies without affecting the outer script’s other calls

#### Scenario: A flat disclosure disappears between draws

- **WHEN** a card update or session recheck removes or renames a promoted call or script and a later update restores its ID and name
- **THEN** the replacement inherits neither the old fold nor a pending click, even if Pi never drew the intermediate state or the user was in Original
- **AND** an independently identified call keeps its fold when only its result changes or a sibling disappears, even if that sibling came first
- **AND** a pending click on that surviving call still applies if the same header remains on screen

#### Scenario: Return to the same flat activity

- **WHEN** a user switches to Original and back to Separate (flat) for the same invocation, even if Pi rechecks its saved result in between
- **THEN** surviving calls and script details recover their individual open or closed states without running tools again
- **AND** only the current linked result can supply controls or bodies

#### Scenario: Return from Original after idle compaction

- **WHEN** Pi-Bolt compacts the transcript while a live or replayed Code card is shown in Original
- **THEN** returning to the detail layout preserves independent disclosure choices, available child results and Script output roles without executing tools again
- **AND** a replay or a different parent cannot inherit a live result by matching the call ID

### Requirement: Label and bound saved evidence

Without a verified body, the row SHALL use recorded status, retained previews or supported requested details rather than invent an actual result. For request details, summaries SHALL prefer matched live input, then valid retained facts from the same parent and child, then complete values from a native argument preview only if retained input is absent. Call and result measurements SHALL remain distinct.

#### Scenario: A recorded child request is incomplete

- **WHEN** a child result or argument is missing, truncated, invalid or conflicting
- **THEN** no unfinished value is completed and no invalid retained request is repaired from a preview; no measured count or exit fact is inferred from missing results

#### Scenario: A retained request can be interpreted

- **WHEN** saved inputs establish a supported Read, Write or patch request but have no usable result body
- **THEN** the row can show requested quantities or a clearly labeled requested diff; historical custom interpretation uses the declaration at the occurrence, not today's registry

#### Scenario: A saved exec child has a linked preview only

- **WHEN** delivery links retained content to a recorded child without a verified renderer body
- **THEN** it can open as Saved preview independently of any retained request display; an image already shown in Script output is referenced instead of duplicated

#### Scenario: The child image is linked to hidden script output

- **WHEN** Call & script output is Hide and the current delivery explicitly links an image in a saved child preview to an image in the script output
- **THEN** opening the child presents that occurrence through Pi's media display without revealing other script output
- **AND** closing and reopening the child or reloading the delivery does not lose or duplicate the image

#### Scenario: Make script sections available again

- **WHEN** Call & script output changes from Hide to Show on a card with linked images
- **THEN** the child references those images instead of displaying them, even if the script section is folded
- **AND** images retained directly in the child's preview stay there

#### Scenario: Only reported multiline input remains

- **WHEN** a saved trace reports multiline text such as a patch but the child request was not retained
- **THEN** the preview identifies it as reported input and displays the lines with any supplied omission markers
- **AND** it does not present that text as a verified request or an applied change

#### Scenario: A trace reports different or incomplete input

- **WHEN** a recorded launch lacks retained arguments and a linked trace has no input, a shortened copy or different text
- **THEN** the action and count stay the same and any displayed trace input remains labeled as reported
- **AND** an unavailable or oversized reported-input preview does not by itself discard the call, its siblings or independently verified evidence

### Requirement: Preserve final Script output independently of tool bodies

Where the selected layout displays Script output, it SHALL follow activity and show the final supplied content, including errors and truncation notices. It SHALL NOT infer print order or attribution, deduplicate against children, restore hidden content or read spill files. Exec SHALL retain delivered text, media and informational blocks together. Native Codemode MAY omit a separate leading block only when identified as producer framing under its supported format.

#### Scenario: Native codemode has verified output items

- **WHEN** identified native framing allows observed text, return, console or image items to be matched to the final result
- **THEN** Script output can show them in order with remaining notices

#### Scenario: Output attribution is unavailable

- **WHEN** standalone native text headers form one complete numbered sequence
- **THEN** Script output may split on those printed boundaries without inferring calls; incomplete, inconsistent or repeated numbering or spill references retain the combined output

#### Scenario: Another text block looks like a header

- **WHEN** the first block is not recognized as producer framing, or a later block repeats the framing text
- **THEN** that content remains in Script output

### Requirement: Preserve renderer-owned spacing and controls

Script output SHALL use Pi text and media presentation without tool-specific inspection controls. Decorative framing SHALL NOT remove supplied whitespace, horizontal output padding, native media spacing, or renderer-owned layout. Ordinary and Original cards SHALL retain native layout.

#### Scenario: Tool Views renders a tool body

- **WHEN** Script output appears alongside a verified child using a selected renderer such as Tool Views
- **THEN** Script output uses ordinary text and media presentation without the selected child's tool-specific controls

### Requirement: Format JSON only on a display copy

Script output MAY reflow whitespace in complete JSON objects or arrays on a display copy. Number spellings, duplicate keys, key order, strings and escapes SHALL remain intact. Identified informational blocks, scalars, mixed logs and incomplete JSON SHALL NOT be reformatted. If supplied or proposed text exceeds the limits for the whole result, or formatting fails, original text SHALL remain in place without new truncation or a layout change.

#### Scenario: JSON contains a repeated key

- **WHEN** a complete short JSON object with duplicate keys is formatted
- **THEN** both entries stay in order without changing the original result

### Requirement: Present each delivery's activity once

A matching wait SHALL show only its own recorded calls, in place and in recorded order. A cumulative trace SHALL NOT repeat an earlier call or supply another call's reply. Verified calls from consecutive deliveries SHALL follow normal grouping. A wait without calls SHALL preserve output or state without counting as a script launch. Failed waits and stop requests SHALL remain inspectable as separate rows, including when script details are hidden.

#### Scenario: A linked exec awaits a result on a long branch

- **WHEN** an exec has yielded or a continuation is displayed and new records arrive
- **THEN** each exec and wait remains a separate call. Declarations, uniqueness and order use the path from the last checkpoint before the latest retained range, or from the root if there is none
- **AND** normal appends give the same attribution as reconstruction. When Pi can look up entries by ID and the indexed path remains valid, subsequent draws narrow lookups to relevant candidates without revisiting unrelated completed programs
- **AND** the same cell ID alone does not establish one execution lifetime

#### Scenario: A later conflict changes which wait can supply a preview

- **WHEN** a new program reuses the cell ID between a yield and a matching wait
- **THEN** the wait cannot supply a reply across that restart, even if the intervening program failed
- **AND** a later duplicate ID anywhere on the branch can disqualify a previously eligible delivery. Re-evaluate the affected lifetime in branch order and verify the actual source before use
- **AND** a temporarily unreadable candidate that becomes readable again is considered in its original position, not as a new delivery at the end

#### Scenario: Equivalent cell requests

- **WHEN** a renamed continuation has inactive null controls and a compatible result with the requested cell ID
- **THEN** it follows the same rules as a wait; a mixed program and continuation request does not establish either role
- **AND** a contradictory declaration, including a required non-nullable control supplied as null, cannot authorize a continuation or supply a delayed reply, even in a nested scope
- **AND** withholding descendants preserves the recorded call's status, timing and result; a verified nested continuation retains its own outcome without counting as a script launch

#### Scenario: Strict and historical continuation inputs

- **WHEN** a wait has neutral timing or output limits inside nullable alternatives, or a historical wait with no declaration includes a string or null displaySummary
- **THEN** a matching marked result can establish the continuation without manufacturing missing required fields or interpreting display text as input
- **AND** an implicit stop, unknown active input or incompatible declared value prevents that interpretation. All supplied result identifiers must agree before linking activity or attributing a later reply.

#### Scenario: Trace disagreement across deliveries

- **WHEN** eligible deliveries in the same cell lifetime assign a trace to different children, give conflicting final replies or show a settled trace as `running` or `blocked` again
- **THEN** the disputed late preview is withheld even across different parents. Local replies and other cell lifetimes are unaffected
- **AND** every explicit tool outcome must agree with the recorded child. A reply without an error flag neither asserts success nor cancels a conflict, regardless of arrival order

#### Scenario: Multiple waits

- **WHEN** one exec and two waits record two, one and one finished commands respectively, including repeated commands
- **THEN** Flat can show four commands, once each, without an extra wait member
- **AND** intervening messages still break the group

#### Scenario: A trace window rolls or an observation lags

- **WHEN** Pi confirms a complete ordered inventory but some trace bodies have expired or remain pending
- **THEN** the recorded calls remain inspectable without presenting an unconfirmed body as a verified result
- **AND** in a yield or final delivery, `running` and `blocked` mean the trace is pending. Neither status alone reports a running Pi child. Even if that pending trace has no corresponding recorded call, it cannot by itself keep otherwise eligible calls nested or change their outcomes
- **AND** a pending trace cannot confirm or disprove a final result. Neither a pending reply nor a later saved preview establishes that the body is absent. A Read cannot show a requested line range on that basis

#### Scenario: A pending trace finishes in a later wait

- **WHEN** a yield leaves a child reply pending and a matching wait in the same cell lifetime yields again or finishes successfully
- **AND** the active branch uniquely links the pending trace and its completion to the same child, with both inputs matching that child’s retained request
- **THEN** separate layouts show the saved preview on the original child, without repeating the call, altering its outcome or replacing an existing reply
- **AND** ambiguous or withdrawn evidence leaves the reply unavailable; a late preview does not authorize a native result renderer
- **AND** an otherwise eligible wait can supply or dispute the reply even when shown as a single row. Failed waits, terminations, stop requests and protected or unrelated deliveries can do neither

#### Scenario: A wait returns only output or a terminal status

- **WHEN** a linked wait delivers output, no new output, a failure or termination
- **THEN** its own result or state remains inspectable without repeating earlier child results
- **AND** a mismatched cell or an unrelated shell recovery does not supply continuation activity

### Requirement: Keep known calls when only details expire

An accounted loss of optional detail SHALL NOT hide independently established calls. Losing a result or trace alone SHALL NOT remove request facts still verified for that child. Replacement SHALL require each scope's own links and outcome and preserve evidenced call order across parents. Summary eligibility SHALL NOT grant access to a renderer, script output or late reply.

#### Scenario: Argument omission and trace retention overlap

- **WHEN** a settled delivery identifies 51 consecutive direct calls, Pi omitted some arguments, and the extension accounts for the one expired trace while the remaining 50 match
- **THEN** each eligible call appears once in recorded order and the first can show its own status without the expired result
- **AND** a missing preview does not move a later preview to the first call
- **AND** confirmed expiry establishes that the body is absent. Repeating the trace in the same delivery or a later wait cannot restore the expired result

#### Scenario: Direct children do not determine interleaving

- **WHEN** both scripts qualify for replacement, the outer script calls the inner script and a Write, and the inner script calls a Read
- **THEN** a recorded start order of inner, Write, Read yields Write then Read in flat mode; inner, Read, Write yields Read then Write
- **AND** in either case the outer script has two direct calls and the inner script has one; if the order across parents is unknown, the affected scope stays intact

#### Scenario: Only an inner delivery loses a preview

- **WHEN** a linked inner script has its own outcome and ordered direct children and its delivery accounts for a missing trace
- **THEN** that scope uses its own membership and trace counts, not the root's totals
- **AND** without the inner outcome the enclosing list alone cannot replace the script with its descendants or count descendants as direct children

#### Scenario: The apparent shortfall does not explain a mismatch

- **WHEN** a delivery reports dropped traces and the remaining traces either claim one child twice or explicitly contradict Pi’s recorded tool outcome, such as reporting tool failure for a recorded success
- **THEN** keep the affected scope together for inspection rather than assigning disputed replies to children, even as previews
- **AND** independently verified calls and outcomes remain inspectable within that scope. A conflicting outcome alone does not discard the original result

#### Scenario: A provider returns after a tool fails, or throws after it succeeds

- **WHEN** a trace says `done` for a Pi tool recorded as failed, or `error` for one recorded as successful
- **THEN** the tool keeps Pi’s outcome, with or without dropped traces; returning or throwing does not itself contradict that outcome
- **AND** on replay, a trace alone can supply a saved preview but cannot verify a final tool result, its measurements or its renderer. A separate, verified process report can establish exit status, receipt of output or continuation without authorizing a result body
- **AND** a provider failure alone does not disqualify a matching tool result. The failure stays with its delivery, never as a late reply to an earlier success. If separate rows would hide it, keep the enclosing aggregate or Original

#### Scenario: A trace claims no Pi call

- **WHEN** a `done` or `error` trace has an empty list of native call IDs
- **THEN** it claims no Pi child, cannot fill a missing reply and is not pending for a later wait. Independently verified calls remain valid
- **AND** if separate rows would lose that activity, its output or an independent error, keep the smallest aggregate that preserves them, or Original

#### Scenario: Two direct calls lack traces but only one drop was reported

- **WHEN** no trace names either of two direct calls in the final inventory of one scope and the delivery reports a single drop
- **THEN** neither result is available from that list, and the count alone cannot establish which result expired
- **AND** both calls keep their verified requests; each retained result needs a fresh matching trace before use
- **AND** even if two drops are reported instead, they cannot establish expiry while a pending or failed trace with no native call ID could explain a gap. A pending trace that names one child accounts only for that child
- **AND** a wait’s cumulative drop count alone cannot establish that the result of one of its own calls has expired

#### Scenario: A continuation repeats an earlier trace

- **WHEN** a wait repeats an earlier trace without a corresponding call in its own recording
- **THEN** the repeated trace contributes no call to the wait and does not supply an argument omitted from the earlier record
- **AND** repeating activity already delivered as settled, even without a native call ID, neither forces an aggregate view of the wait nor blocks an unrelated late preview

#### Scenario: A script loses both its command and its receipt

- **WHEN** a nested script has a fixed declaration and a successful tool record but no linked script outcome
- **THEN** its operation still counts as a script, but the settled row is neutral and no inner body or successful script outcome is inferred

#### Scenario: A script tool has no conclusive script outcome on replay

- **WHEN** a nested exec tool is recorded as failed or unfinished, the saved delivery reports a result but no script error, and there is no other evidence of the script’s outcome
- **THEN** the script stays separate, with the recorded tool status and any available saved output; missing failure text does not imply success
- **AND** if a linked live observation instead confirms failure and ordered activity, that evidence can support promotion without restoring omitted output

#### Scenario: Only part of a nested delivery survives

- **WHEN** truncation leaves out the script outcome or drop count but an intact, uniquely attributable trace proves that a child result changed
- **THEN** missing fields do not imply success, zero drops or permission to show content; the changed result still loses its old renderer
- **AND** if truncation could hide a competing claim, the trace alone cannot establish a unique match or replacement

#### Scenario: An outer trace is damaged but an inner list is intact

- **WHEN** a damaged outer trace prevents flattening while an independently linked inner scope still identifies its direct calls
- **THEN** loss of the inner script’s own renderer does not remove those calls, their verified requests or independently verified child results
- **AND** if the inner list proves a child was removed, its old body and disclosure cannot return through a leftover trace, even if the outer scope later recovers

#### Scenario: A matched live request outlasts the result

- **WHEN** a saved delivery accounts for omitted arguments, the live request is still verified for that child, and the result no longer fits or the trace has expired
- **THEN** the child's summary keeps its known target in either separate layout without claiming a verified result body
- **AND** a fresh session with no such target evidence counts the same independently identified operation without the target

#### Scenario: An edit is counted inside or outside its parent

- **WHEN** a delivery identifies one ordinary edit and one edit through an apply_patch definition without the latter's arguments
- **THEN** the retained heading counts two edits, and the same calls count as two edits when eligible for a flat group
- **AND** neither layout counts a requested change as an applied one

#### Scenario: A child has no confirmed ending

- **WHEN** a child was last reported running or recorded as `unfinished`, its parent has finished and no other observation establishes the child outcome
- **THEN** the parent counts no running or successful child for that call, and its row, group and inspection agree that completion is unknown
- **AND** a recorded duration or preview alone does not establish an ending
- **AND** an `unfinished` entry still counts as a recorded call. It proves neither that a sibling is missing nor that the list is complete. If the full membership or order is uncertain, keep the available nested activity without promoting the scope
