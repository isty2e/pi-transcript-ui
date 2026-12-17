# Code invocation presentation

## Purpose

Present activity and output from supported code invocations consistently while preserving the distinction between actual calls, retained previews and script output.

## Requirements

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

Separate (flat) SHALL use only the current, linked evidence for each scope. When Pi rebuilds the transcript from saved evidence, including on reopening, branch changes or compaction, it MAY show fewer promoted calls or different groups than before. Missing script outcomes SHALL NOT be inferred from successful child calls or a generic recorded tool status. Missing bodies SHALL use existing preview or status behavior.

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

- **WHEN** an admitted record is replaced, withdrawn, or no longer uniquely bound to the current invocation
- **THEN** its contribution and group membership reflect the current evidence before the next draw or navigation read
- **AND** a withdrawn result does not reappear through a stale body or control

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

Children SHALL retain Pi's selected call and result bodies in place with their controls when usable start and final evidence matches the current parent, tool name and call ID. An exec trace SHALL confirm the result; missing or altered results SHALL NOT be reconstructed. Pi's selected call renderer SHALL be usable for a linked retained exec request even without the original result. The saved reply remains a preview.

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

#### Scenario: The original body evidence could not be retained

- **WHEN** the parent could not be bound, a retention limit was reached, or the original child evidence is otherwise unavailable
- **THEN** the child can show saved evidence or status without a renderer body

#### Scenario: Saved output is not equivalent to the observed child result

- **WHEN** the saved exec delivery redacts a result or shifts a child's image to Script output
- **THEN** the child uses only the retained request, saved preview or status; it does not reuse the wider same-session result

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

#### Scenario: A child body fails to display

- **WHEN** an isolated child's renderer cannot construct or display its body
- **THEN** its row tries Pi's generic display of the same current original request and result when available, or shows supported retained details or status if it cannot display a body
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
- **AND** if that evidence no longer matches, only the current saved request, preview or status can supply the child body

#### Scenario: Promote a verified saved child to a flat row

- **WHEN** Separate (flat) shows a child verified for the same mounted exec, even after a layout change or an equivalent copy of the recorded calls
- **THEN** the row offers the selected call and result renderers without re-executing the tool
- **AND** rechecking the same saved entry preserves the visible renderer and its local controls while the request and result still match
- **AND** a changed or withdrawn result loses its renderer without affecting verified siblings, even if the old value later returns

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

- **WHEN** eligible deliveries assign a trace to different children or regress a terminal trace to running
- **THEN** no disputed late preview is shown, even across distinct parents, without replacing local replies or affecting another cell lifetime

#### Scenario: Multiple waits

- **WHEN** one exec and two waits record two, one and one finished commands respectively, including repeated commands
- **THEN** Flat can show four commands, once each, without an extra wait member
- **AND** intervening messages still break the group

#### Scenario: A trace window rolls or an observation lags

- **WHEN** Pi confirms a complete ordered inventory but some trace bodies have expired or remain pending
- **THEN** the recorded calls remain inspectable without presenting an unconfirmed body as a verified result

#### Scenario: A pending trace finishes in a later wait

- **WHEN** the active branch uniquely links a missing child reply from a yield to a completed trace in a later wait for the same cell
- **THEN** separate layouts show the saved preview on the original child, without repeating the call, altering its outcome or replacing an existing reply
- **AND** ambiguous or withdrawn evidence leaves the reply unavailable; a late preview does not authorize a native result renderer

#### Scenario: A wait returns only output or a terminal status

- **WHEN** a linked wait delivers output, no new output, a failure or termination
- **THEN** its own result or state remains inspectable without repeating earlier child results
- **AND** a mismatched cell or an unrelated shell recovery does not supply continuation activity

### Requirement: Keep known calls when only details expire

An accounted loss of optional detail SHALL NOT hide independently established calls. Each replaced scope SHALL require its own verified order, links and outcome. Summary eligibility SHALL NOT grant access to a renderer, script output or late reply.

#### Scenario: Argument omission and trace retention overlap

- **WHEN** a settled delivery identifies 51 consecutive direct calls, Pi omitted some arguments, and the extension accounts for the one expired trace while the remaining 50 match
- **THEN** each eligible call appears once in recorded order and the first can show its own status without the expired result
- **AND** a missing preview does not move a later preview to the first call

#### Scenario: Only an inner delivery loses a preview

- **WHEN** a linked inner script has its own outcome and ordered direct children and its delivery accounts for a missing trace
- **THEN** that scope uses its own membership and trace counts, not the root's totals
- **AND** without the inner outcome the enclosing list alone cannot replace the script with its descendants or count descendants as direct children

#### Scenario: The apparent shortfall does not explain a mismatch

- **WHEN** a delivery reports dropped traces but the remaining traces claim a child twice or disagree with a recorded completion
- **THEN** the affected scope keeps its aggregate presentation rather than attributing those traces to children

#### Scenario: A continuation repeats an earlier trace

- **WHEN** a wait repeats an earlier call's trace without recording that call in this delivery
- **THEN** the repeated trace contributes no call to the wait and does not supply an argument omitted from the earlier record

#### Scenario: A script loses both its command and its receipt

- **WHEN** a nested script has a fixed declaration and a successful tool record but no linked script outcome
- **THEN** its operation still counts as a script, but the settled row is neutral and no inner body or successful script outcome is inferred
