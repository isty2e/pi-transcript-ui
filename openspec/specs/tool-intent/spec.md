# Tool intent

## Purpose

Allow a model to supply optional purpose text for a concise row without changing the tool's own arguments or conversation history.

## Requirements

### Requirement: Extend only compatible request declarations

When enabled, intent SHALL offer displaySummary on supported JSON object declarations, including compatible client custom tools. Purpose SHALL be optional; when the provider needs a required field, it SHALL allow null. Incompatible declarations SHALL stay unchanged and existing tool-owned fields SHALL stay tool-owned. Disabling intent SHALL stop offering purpose and hide it without deleting saved data.

#### Scenario: A custom tool declares freeform grammar

- **WHEN** a provider request contains that tool instead of a supported object schema
- **THEN** the declaration remains unchanged and does not produce a missing-schema warning

#### Scenario: The request contains no matching tool declarations

- **WHEN** purpose guidance is enabled and the provider payload is an object with no declaration matching an active tool
- **THEN** the request proceeds unchanged without an intent injection warning

#### Scenario: The request or a matching declaration is unsupported

- **WHEN** purpose guidance is enabled but the provider payload is not an object or a matching non-freeform tool declaration lacks a recognized schema
- **THEN** the unsupported payload or declaration stays unchanged and the extension may warn about it

### Requirement: Keep extension-owned purpose separate from tool data

The extension SHALL remove its own purpose field from the arguments sent to tools and replayed to models, even when it rejects the text. It SHALL accept usable purpose only from the call's effective arguments on normal assistant message completion. A persistence failure SHALL be reported without undoing the display. Restore SHALL match saved model metadata by call ID to its original, normally completed message on the active branch and exclude calls with argument errors.

#### Scenario: User revisits a branch

- **WHEN** a matched call and its saved purpose are restored from that branch with intent enabled
- **THEN** the row can use the purpose without adding it to a later tool request

#### Scenario: A call ends before the assistant message breaks off

- **WHEN** the model supplies an extension-owned purpose and Pi aborts, reports an error or reaches its output limit before normal message completion
- **THEN** no call in that message acquires or saves a purpose, even if its own argument stream ended
- **AND** the display-only field stays out of tool data and subsequent model requests

#### Scenario: Two calls finish in the same normal message

- **WHEN** one call has a usable extension-owned purpose and the other has an argument parse error
- **THEN** only the first acquires a purpose, even if the tool later rejects its request
- **AND** neither hands an extension-owned field to Pi for validation
- **AND** Pi's diagnostic can quote malformed input. The extension preserves that error and never uses the quotation as purpose.

#### Scenario: The offered field is null

- **WHEN** a normally completed call supplies null for the extension's required nullable field
- **THEN** the extension removes the field without displaying or saving a purpose

#### Scenario: A retry changes the declaration

- **WHEN** a new request uses a tool-owned `displaySummary` instead of the field the extension offered on the earlier attempt
- **THEN** the new argument remains tool data and supplies no purpose, even if the name and call ID recur

#### Scenario: Another provider payload arrives during a response

- **WHEN** the assistant is already streaming a response to an augmented request and Pi prepares another payload, such as a cache refresh
- **THEN** the new payload cannot change which fields belong to that response or create a purpose record of its own

#### Scenario: A legacy record belongs to an interrupted message

- **WHEN** the active branch contains a saved purpose for an interrupted call followed by a normal retry with the same ID
- **THEN** the old text appears on neither call and only the retry's own saved purpose can appear on the retry
- **AND** unmatched or conflicting metadata supplies no purpose and reading the branch writes nothing

#### Scenario: Two cards look identical after a retry

- **WHEN** the interrupted call and its retry have the same tool name, call ID and arguments, and only the retry has an accepted purpose
- **THEN** only the card linked to the retry can show that purpose
- **AND** a card that cannot be attributed to either message shows neither message's purpose

#### Scenario: Compaction keeps the call but omits its metadata from the rendered history

- **WHEN** the first retained assistant message has a matching purpose entry just before it on the active branch
- **THEN** its row can use the purpose even if the entry itself is outside the rendered range
- **AND** looking up that entry brings back no earlier row and never crosses a different message, compaction or branch summary

#### Scenario: Saving fails after acceptance

- **WHEN** appending purpose metadata fails for a normally completed message
- **THEN** the extension reports the failure, keeps the accepted text available for the current calls and still removes the display-only fields
- **AND** after a reload only matching records present on the selected branch can supply purpose

### Requirement: Keep purpose transport independent of tool presentation

When intent is enabled, compatible requests SHALL offer and collect optional purpose using the same transport rules regardless of whether tool presentation is attached, has failed to attach or is not used by the host. Tool rows displayed by Pi's native fallback SHALL NOT gain extension purpose decoration.

#### Scenario: Intent is enabled while tool presentation is unavailable

- **WHEN** a compatible request runs after tool-row attachment fails and supplies an extension-owned purpose
- **THEN** the purpose is kept out of execution and model-facing history and can be saved for the call
- **AND** a later working attachment can show the saved purpose without altering the original tool data

### Requirement: Cooperate with host prompt composition

On structured hosts, intent SHALL add, update or remove only its own prompt section; other sections and an explicit complete prompt override SHALL remain authoritative. On legacy string-prompt hosts, enabled intent SHALL append guidance to the existing prompt; disabled intent SHALL leave it unchanged. Language choice and generation length guide the model rather than requiring purpose on every call or translating past text.

#### Scenario: Intent is turned off while another extension adds guidance

- **WHEN** the next structured prompt is composed
- **THEN** only Transcript UI's guidance is removed

### Requirement: Show purpose only when available and enabled

Purpose SHALL be optional and come from extension-owned call metadata. It SHALL be visibly separate from the preceding description, outcome and available metrics without replacing command, status or error styling. It MAY be shortened or omitted to fit and SHALL leave no separator when absent. An absent or unusable purpose SHALL NOT be replaced with generic text. Generation length counts Unicode code points; display limits count terminal columns and SHALL NOT affect tool data.

#### Scenario: The model omits purpose

- **WHEN** the command or target explains the call and no purpose is supplied
- **THEN** the summary has no substitute and can use the remaining width for its description

#### Scenario: An argument has the same name as the optional purpose field

- **WHEN** an ordinary or Code tool call has a raw `displaySummary` argument but no acquired purpose for that call
- **THEN** the summary does not use the argument as purpose
- **AND** the original tool arguments and stored records remain unchanged

### Requirement: Keep purpose guidance and provider schemas on the same run policy

When a run composes its prompt, the extension SHALL use the same tool-purpose policy for that prompt and subsequent provider requests of the run. Changing profiles or saving settings can update presentation immediately; it SHALL NOT change the captured generation policy.

#### Scenario: Save another purpose policy while a run is active

- **WHEN** a user changes tool-purpose settings between provider requests of a run
- **THEN** subsequent requests and retries of that run continue using the policy captured for its prompt
- **AND** a new prompt uses the newly applied settings
