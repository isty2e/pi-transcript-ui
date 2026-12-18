# Architecture

The LikeC4 model in this directory is the reference for the current architecture and domain model. See [OpenSpec](../openspec/specs/) for observable behavior and support limits.

From the repository root, use [LikeC4](https://likec4.dev/) to open the model:

```sh
likec4 start architecture
```

| View | Start here to review |
| --- | --- |
| Pi Transcript UI in a Pi session | Pi's responsibilities and how optional extensions fit into the same process. |
| Transcript UI components and ownership | Session attachment, ordinary rows, intent, settings and checkpoints. |
| Code observation, normalization and rendering | The shared Codemode/exec path and the point where Pi selects a child renderer. |
| Code invocation domain | Ordered activity, parent identity, admitted terminal evidence, saved previews and Script output. |
| Tool summary and grouping domain | Request provenance, result evidence, measurement and disclosure. |
| Session decoration and settings domain | Checkpoints, purpose records and configuration. |
| Fullscreen input: owners and handoffs | How Pi-Bolt routes a wheel or click, who receives release and what survives compaction. |
| Lifecycle views | Follow a verified child, a saved preview, or an interactive attachment through its owners. |

The component views distinguish public Pi APIs from host-internal seams and from observed records or flags. The domain views describe facts and projections, not additional processes, services, or session records.

Update the relevant model and views when a change moves responsibility, adds a dependency, or changes a domain boundary. Keep behavioral requirements in OpenSpec. Check the model from the repository root:

```sh
likec4 format architecture --check
likec4 validate architecture
```
