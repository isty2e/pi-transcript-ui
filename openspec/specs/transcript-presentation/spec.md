# Transcript presentation

## Purpose

Make Pi's tool activity easier to scan and inspect without changing execution or replacing the session transcript.

## Requirements

### Requirement: Preserve native execution and inspection

Compact presentation SHALL preserve Pi's execution, permissions and execution records. Opening an ordinary row SHALL keep its summary and use normal Pi expansion to show the selected renderer's own view, without imposing a preview length. Renderer-local controls and input within the body SHALL stay with the selected renderer. Derived rows SHALL NOT create tool calls or execution records.

#### Scenario: Inspect an ordinary collapsed call

- **WHEN** a user opens a compact call
- **THEN** the selected native body is available without calling the tool again or activating a renderer-local control

### Requirement: Compose through Pi rather than a peer extension

Transcript UI SHALL work without any optional renderer extension and SHALL NOT import, require, detect, or special-case one. Renderer extensions remain independent. For actual calls, Transcript UI SHALL use the renderer selected by Pi, not invoke a peer-specific integration. It SHALL NOT fabricate calls, events, arguments or results to obtain a renderer.

#### Scenario: Run with or without Tool Views

- **WHEN** Tool Views is absent or present during a supported actual call
- **THEN** Transcript UI uses the same presentation path and displays the renderer Pi selects in that installation

### Requirement: Group adjacent eligible calls

Grouping SHALL use adjacency and the selected exploration or mutation family within the transcript or within a single Code invocation. Exact-name settings SHALL take precedence over automatic recognition of compatible mutations. Counts SHALL count calls, not operations inside a call. Mixed groups SHALL NOT label every member as the same operation.

#### Scenario: A standalone writer separates two mutations

- **WHEN** an explicitly standalone writer or a built-in removed from its default list sits between eligible mutations
- **THEN** the writer stays separate and the calls on opposite sides are not combined

#### Scenario: Tool-only response boundaries

- **WHEN** eligible calls span completed tool-only assistant responses that contribute no visible content in Pi's standard assistant renderer
- **THEN** those responses do not split the run, but prose, thinking, notices, streaming assistant responses and family changes do

#### Scenario: An unrecognized item sits between eligible calls

- **WHEN** a transcript item has no recognized role in grouping
- **THEN** it stays in place with its original rendering and ends the run, even if it draws no rows

### Requirement: Keep tools in opaque containers with their renderer

Transcript UI SHALL leave tools inside opaque entries of the attached transcript to the container that owns them. It SHALL NOT discover or regroup those tools or add them to its navigator.

#### Scenario: A renderer owns a container of tools

- **WHEN** an opaque transcript component contains calls that would otherwise be eligible for grouping
- **THEN** the component keeps its rendering and controls, and the calls inside it do not participate in surrounding groups or Transcript UI navigation

### Requirement: Keep disclosures independent

Groups and members SHALL have separate expansion states. Closing a group SHALL hide members without losing their choices. The keyboard navigator SHALL move through available groups and members, let users toggle them independently, and restore editor focus on exit. The extension SHALL preserve Pi's native bulk toggle.

#### Scenario: Reopen a closed group

- **WHEN** a group is closed and reopened
- **THEN** a previously expanded member is still expanded

### Requirement: Match controls to the active terminal surface

With no active alternative compositor, ordinary Pi SHALL support keyboard disclosure and Pi native fullscreen SHALL support keyboard and mouse disclosure. When the alternative compositor is active, it SHALL own mouse choices and the extension's keyboard navigator SHALL be unavailable. Installing an inactive compositor SHALL NOT disable the navigator. Native fullscreen combined with that compositor is unsupported.

#### Scenario: An installed compositor is inactive

- **WHEN** regular Pi has an installed but inactive alternative compositor
- **THEN** Ctrl+Shift+O and /transcript-ui tools can still open the navigator

### Requirement: Keep unsupported surfaces native

When interactive attachment fails, Pi's original presentation and controls SHALL remain available. New intent requests and specialized code presentation SHALL be suspended until successful attachment or a new session; saved intent records SHALL be retained. Unsupported individual components SHALL stay native with a diagnostic. Cleanup SHALL NOT overwrite foreign replacements. Incomplete cleanup and unexpected errors SHALL be distinguished from unsupported capability.

#### Scenario: The interactive transcript cannot be attached

- **WHEN** the host provides an unsupported transcript container
- **THEN** its original cards and controls remain available, and the extension reports the unsupported surface

### Requirement: Expose discovery and navigation commands

The interactive extension SHALL expose /transcript-ui help, /transcript-ui settings and /transcript-ui tools, including subcommand completion. The bare command SHALL show the installed version and help.

#### Scenario: Discover the installed command options

- **WHEN** a user enters /transcript-ui without an argument
- **THEN** the version and available subcommands are shown
