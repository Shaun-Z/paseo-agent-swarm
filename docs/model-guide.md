# Model guide and Proposals

The Project model guide compares the models selectable on the host with dated, sourced knowledge in `.agents/swarm-knowledge/models.yaml`.

## Proposals

**Proposals** shows model-guide updates for human review. When it is empty, it explains that model-guide proposals appear when you ask the Orchestrator for one, that spawning needs no approval and shows in the Agent dashboard feed, and that swarm configuration changes go through the **Steward** tab. Historical member-proposal and spawn-proposal records remain on disk but are no longer shown. **Draft with an agent** is available when creating a new swarm; existing swarms are edited manually.

## Seed and read the guide

Apply seeds a missing `.agents/swarm-knowledge/models.yaml` from the shipped, sourced baseline. You can copy the YAML into another Project or extend it through Proposals. The Orchestrator can check whole-host route coverage, and members with `swarm.propose` can submit sourced updates for human review. Apply preserves an existing file and shows a warning if it is invalid or seeding fails.

The Orchestrator can consult `swarm_model_guide` to compare selectable host models with the Project's dated knowledge in `.agents/swarm-knowledge/models.yaml`. Its coverage summary counts mapped and stale canonical models separately from unmapped selectable routes. Compact mode is the default, with one line per entry. Filter by exact `modelIds`, `providers`, or `routes` (objects with `provider` and `model`).

Roles with `swarm.propose` or `paseo.read` can use `swarm_model_guide`.

The first page reports coverage for the whole host, even when filtered. If the result has a `nextCursor`, pass it as `cursor` and repeat the same filters and mode. Each page stays within 8,000 UTF-8 bytes. An oversized entry is identified so the rest of the results can still be read. Before an upsert, request `{ "modelIds": ["your-model-id"], "detail": true }` for the complete saved entry, including notes and sources.

Detail also lists selectable modes, thinking options, and effective route metrics with their origin. Both modes mark authored routes that are unavailable on the current host. An explicit ignore list excludes legacy routes from coverage, and suggested model IDs for unmapped routes are hints. A missing file starts as an empty guide.

Research continues until the host coverage is complete or the research budget or limit is reached, with any gaps reported.

## Guide format

The version 3 guide keys entries by vendor model ID and explicitly lists each provider/model route. It records cost tier, speed tier, optional context window and optional maximum output separately as `{ value, basis, sourceIndexes? }`. A cited field points to at least one public HTTPS source using a zero-based index into the entry's sources. The guide derives verified confidence when all present metrics are cited.

Derived tiers are inferred even when their underlying prices or measurements are sourced. A route can override cost tier, speed tier, context window and maximum output using the same provenance. Routes inherit the model’s values for fields they omit. The guide derives confidence separately for the model and each route.

For speed, route confidence uses an explicit override when present, and inherited speed keeps the canonical entry’s evidence. Cost tier 1 is least expensive and 5 most expensive. Speed tier 1 is slowest and 5 fastest.

## Submit and review updates

Submit knowledge updates through `swarm_propose_model_guide`. **Proposals** shows added, changed, and removed entries with their metric evidence and route overrides side by side on wide screens (with **Changed** marking differences; cost and speed show as `3 / 5`), and displays an **Out of date** badge if the guide changed after the proposal. Approving saves version 3 YAML and preserves its comments. Version 1 and 2 guides keep their existing route IDs on read, and scalar v1 metrics become inferred.

Conflicting legacy rows are excluded from estimates and retained with their original YAML until a proposal explicitly resolves them. Pending legacy proposals require resubmission. An entry-only proposal can be approved after unrelated edits if every touched entry still matches its baseline and its routes remain available. Changes to global settings use a whole-file baseline.

Approving one proposal that replaces the ignored routes makes other pending ignore-list replacements stale. Rejecting adds a review record without editing the Project guide or original submission. [Model Researcher role template](../templates/roles/model-researcher.md)

Submit guide updates one at a time. The tool accepts up to 256 KiB of input and a 512 KiB stored diff. An interrupted streamed call can appear canceled before it reaches the tool.
