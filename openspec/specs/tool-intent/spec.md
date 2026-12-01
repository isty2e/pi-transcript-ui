# Tool intent

## Purpose

Allow a model to supply optional purpose text for a concise row without changing the tool's own arguments or conversation history.

## Requirements

### Requirement: Extend only compatible request declarations

When enabled, intent SHALL offer displaySummary on supported JSON object declarations, including compatible client custom tools. Purpose SHALL be optional; when the provider needs a required field, it SHALL allow null. Incompatible declarations SHALL stay unchanged and existing tool-owned fields SHALL stay tool-owned. Disabling intent SHALL stop offering purpose and hide it without deleting saved data.

#### Scenario: A custom tool declares freeform grammar

- **WHEN** a provider request contains that tool instead of a supported object schema
- **THEN** the declaration remains unchanged and does not produce a missing-schema warning

#### Scenario: The active provider has no recognized schema surface

- **WHEN** purpose guidance is enabled but the provider payload or non-freeform tool does not expose a recognized schema surface
- **THEN** the request still proceeds without the extension field; the extension may warn about unavailable injection

### Requirement: Keep extension-owned purpose separate from tool data

An accepted extension-owned purpose SHALL be removed from tool arguments and model-facing history. Saved display metadata SHALL be associated by call ID using the active session branch. A persistence failure SHALL be reported without undoing the display. Intent on a compatible noninteractive host SHALL NOT require a TUI attachment.

#### Scenario: User revisits a branch

- **WHEN** a matched call and its saved purpose are restored from that branch with intent enabled
- **THEN** the row can use the purpose without adding it to a later tool request

### Requirement: Cooperate with host prompt composition

On structured hosts, intent SHALL add, update or remove only its own prompt section; other sections and an explicit complete prompt override SHALL remain authoritative. On legacy string-prompt hosts, enabled intent SHALL append guidance to the existing prompt; disabled intent SHALL leave it unchanged. Language choice and generation length guide the model rather than requiring purpose on every call or translating past text.

#### Scenario: Intent is turned off while another extension adds guidance

- **WHEN** the next structured prompt is composed
- **THEN** only Transcript UI's guidance is removed

### Requirement: Show purpose only when available and enabled

Purpose SHALL be optional. Present purpose SHALL appear at the end of the summary after an em dash in the theme's thinkingText color without changing status or command colors. An absent or unusable purpose SHALL NOT be replaced with a generic one. The generation length counts Unicode code points; display limits count terminal columns and SHALL NOT affect tool data.

#### Scenario: The model omits purpose

- **WHEN** the command or target explains the call and no purpose is supplied
- **THEN** the summary has no substitute and can use the remaining width for its description
