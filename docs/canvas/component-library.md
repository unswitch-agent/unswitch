# Canvas · Component library

**Deferred draft · Not approved for implementation**

[Canvas](../canvas.md) · Previous: [Start and tiles](start-and-tiles.md) · Next: [Generated apps](generated-apps.md)

Let the assistant and other people build small tools from tested parts, save them as templates and share the parts in a public repository. The first release has one fixed calculator. This draft covers what happens if people need many different ones.

## Before this starts

1. **Repeated demand.** People in the Canvas tests asked for at least three tools that the calculator can't express.
2. **A stable contract.** Browser, chart or calendar panels have used the same state and action rules for at least one release. Publishing earlier would freeze a contract that only simple controls had tested.
3. **A proven format.** [Markdown views](markdown-views.md) has shipped blocks that hold their own data.

## The recipe format

A recipe describes a tool as data. It lists controls, inputs, calculations and outputs, with no code.

**Decided.** A recipe is saved as Markdown, using the blocks in [Markdown views](markdown-views.md). json-render draws it and is never the saved copy. This replaces the earlier recommendation to extend json-render as the only format.

Unswitch already uses json-render for visuals. Version 0.24 includes state, two-way bindings, named computed functions, repeated items and actions. The current [visuals catalog](../../plugins/visuals/catalog.ts) declares no actions and has no input controls such as sliders.

| Option | For | Against |
| --- | --- | --- |
| **Markdown, drawn by json-render** (chosen) | People can read and edit it. It works as a note and in other apps. Keeps the existing renderer and validation. | Needs a parser and a schema for each block. |
| json-render only | One format, already validated | People can't read or edit it, and it can't live in a note. |
| Another new format | Exact control over what is allowed | A second renderer and set of documents to maintain |

The `calc` block covers one quantity and simple costs. A tool that needs more gets a new kind of block with its own schema, never a formula language inside Markdown.

### Rules for recipes

- Allow only named functions shipped with Unswitch. Start with add, subtract, multiply, compare, sum, select, sort and apply to each row. Comparing one guest count across several venues needs the last one, so include it on purpose and cap the row count.
- Allow no JavaScript, HTML, custom CSS, outside addresses or remote files. Refuse cycles and deep nesting.
- Turn off watchers that trigger actions. An action from a recipe is a request to an existing tool, with its usual review.
- Use whole numbers in minor units for money. Refuse overflow, mixed units and missing inputs.
- Pin the exact version of every control. Never draw unknown fields, types or future versions. Show their text instead.
- Starting limits per tool are 32 KiB of definition, 64 controls, 12 levels and 64 KiB of state.

## What a control must provide

| Part | Requirement |
| --- | --- |
| Description | ID, version, role, translatable labels, settings, state, allowed changes, outputs and what is saved, copied or kept in a template |
| Behavior | One pure function applies a checked change. Mouse, touch, keyboard, voice and assistant all use it. |
| Access | A native HTML control where one exists, otherwise a [WAI-ARIA pattern](https://www.w3.org/WAI/ARIA/apg/patterns/). A slider also has a number field. |
| Appearance | Unswitch tokens and container queries, light and dark themes, no global styles or remote fonts |
| Independence | Two copies with the same local ID in different panels never affect each other. Closing a panel releases every subscription. |
| Limits | No network, credentials, timers or model calls. At most 5 KiB of compressed code beyond the shared renderer. |

A control can't choose its own renderer or decide how risky an action is. Unswitch sets both.

## Templates

**Save as template** keeps the layout, controls and safe defaults. Everything else becomes a named input, such as `planningNote` or `sourceFile`.

- Remove notes, files, conversations, accounts, private pages and calculated values. Check titles, labels and fixed values for personal details before saving.
- **Use template** always makes a new dock. Later edits to a template never change docks already made from it.
- Templates are private to the profile. Deleting a project deletes its templates.
- Start with **Trip planner** and **File analysis**. Add **Meeting prep** once the calendar panel exists.

## Public repository

Proposed name: `unswitch-agent/unswitch-dock-components`, MIT licensed. Check that the name is free first. Build it inside this repository and move it out only after a release has used it. Keep the existing [Unswitch Cards](https://github.com/unswitch-agent/unswitch-cards) package for response cards and [tiles](start-and-tiles.md#5-unswitch-cards), which only display, and reuse its schemas.

| Path | Contents |
| --- | --- |
| `packages/contract` | Schemas, generated types and validators. No React or network code. |
| `packages/controls` | Controls that can be imported one at a time |
| `packages/recipes` | Example tools with empty, loading, error and filled states |
| `packages/test-kit` | A mock host, synthetic data, conformance checks and size reports |
| `catalog/index.json` | A generated search index with versions, inputs, outputs, sizes and checksums |
| `gallery/` | An offline gallery with phone width, dark mode and keyboard views |

**First controls.** Text, number, money, slider, toggle, choice and date inputs. Text, metric, status, progress, comparison, list and table displays. Stack, grid, section and tabs. Approval and trust controls stay in Unswitch only.

**Trust.** Unswitch ships a reviewed, pinned copy of the catalog. It never loads parts from the repository while running. A shared recipe can use only controls that Unswitch already includes. A new control needs code review and an app update. Saving, copying and searching never upload a private dock.

**Contributions.** Each one includes a description, example, translations, accessibility notes, size report and synthetic tests. Builds from outside pull requests get no release secrets. A maintainer reviews every new control, and a security owner reviews any change to a trust boundary. Withdraw a vulnerable version through an app update that keeps people's saved state.

## Evidence for release

| ID | Exercise | Expected result |
| --- | --- | --- |
| L1 | A person and the assistant each rebuild the venue calculator from the catalog. | The same totals as the built-in one, with no code written. |
| L2 | Ask for a second calculator in another currency. | The same controls with separate state. No download or VM. |
| L3 | Load a recipe with a cycle, an outside address, an unknown control and an unknown function. | Each is refused in both Unswitch and the gallery. |
| L4 | Save a dock with private titles as a template and use it in another project. | Inputs are empty and nothing private is carried over. |
| L5 | A new contributor follows the guide without installing Unswitch. | A working recipe in the gallery, checked and shown at phone width. |
| L6 | Show 12 panels with eight controls each, then open and close them 50 times. | Input stays under 100 ms at the 95th percentile on desktop. No subscriptions remain. |

## Open questions

- Is there an outside audience for the repository, or would it mainly serve Unswitch?
- Should recipes also work in chat, outside a dock?
- Who reviews contributions, and how quickly?
