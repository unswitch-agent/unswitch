# Unswitch Canvas

**Product and engineering specification · Revision 1**

Replaced by [Revision 2](canvas.md) and kept for reference. An early version of Canvas now ships as an experiment, and the sidebar named below is now a menu that opens from a button.

This proposal targets Unswitch v0.1.18 at `2119e50`. It describes a future feature. The [security model](../SECURITY.md) and [runtime architecture](architecture.md) govern every release.

**Recommendation.** Use Dockview to arrange windows. Render ordinary controls in one shared React tree. Give every control a small, versioned state and action contract. Use MCP Apps at the boundary of an isolated application when it brings its own executable interface. This lets a developer publish one slider that can serve hundreds of instances without starting hundreds of runtimes.

**Review priorities.** Sections 2–5 cover user experience and agent behavior. Sections 6–8 specify the component standard, performance targets and public library. Sections 9–10 define security and release gates. Numbers, APIs and package names are proposed design choices.

## 1. Product contract

A **dock** is a named workspace a person and their agent can operate together. Each **panel** is a window onto one app instance. A panel can display an existing resource, hold its own local state, or do both. **Canvas** is where people create, open, save, copy and use docks. Existing Chat, Voice, Notes, Files and Today views remain available.

A user can say, “Open my planning note next to the venue site, build a cost calculator, and show the total for 18 people.” The user moves the slider to 24. “Put that total in the note” must use 24, show the proposed edit when review is required and leave the saved quote unchanged when the slider moves again. “Save this for Lisbon, then copy the setup for Porto” should take two short actions.

**Success means the user can do the same work by touch, keyboard, text or ordinary voice, understand what the agent can see, interrupt it and resume the work safely.** A model, an account connection and a live network must all be optional for arranging a dock and using its local features.

### Scope and decisions

| Area | Decision |
| --- | --- |
| Foundation | Use the MIT edition of [Dockview for React](https://dockview.dev/docs/overview/licence/) inside the current Vite/React UI. Keep the local runtime, paired browser, broker and guest architecture. |
| Layout | Tiled groups and tabs first, optional bounded floating groups on desktop. One logical dock across devices. |
| App kinds | Built-in React adapters, schema-validated declarative compositions and isolated code-generated apps. Support a restricted MCP Apps adapter as a separately gated option. |
| Required built-ins | Hosted Browser, Notes, Chat with Voice, File Viewer, Charts and Calendar. An optional Smart Inbox follows the same contracts and ships independently. |
| Reuse | Save by name, reopen, duplicate an independent working copy, or start fresh from a parameterized template. Maintain a public component repository and an offline catalog. |
| Participants | One local profile and its paired clients. Shared layout changes use optimistic concurrency. Each client keeps its own focus. One user-selected chat controls a dock turn. |
| Boundaries | No arbitrary native window embedding, public dock sharing, automatic plugin installation, unreviewed background agents, or new desktop capture powers. Existing Computer Use and Live Desktop retain their own controls. |

### Reading guide

- [Workspace and responsive layout](#2-workspace-and-responsive-layout)
- [Saving, copying and recovery](#3-saving-copying-and-recovery)
- [State contract and agent operations](#4-state-contract-and-agent-operations)
- [Built-in apps](#5-built-in-apps)
- [Declarative apps and data flow](#6-declarative-apps-and-data-flow)
- [Generated apps and MCP Apps](#7-generated-apps-and-mcp-apps)
- [Public component repository](#8-public-component-repository)
- [Security, privacy and failure handling](#9-security-privacy-and-failure-handling)
- [Implementation and verification](#10-implementation-and-verification)

## 2. Workspace and responsive layout

### Navigation and everyday use

1. Add **Canvas** to the existing sidebar, compact navigation and command palette. Show **New dock**, **My docks**, **Templates** and recent docks in the current project or Personal scope. Search by name locally. A dock URL uses an opaque ID and requires pairing. A link conveys no access.
2. **New dock** opens a blank surface with an app picker and compact chat/voice bar. Offer local starters such as **Research**, **Meeting prep** and **Plan a trip**. Show required apps and empty inputs before instantiation. No sign-in, account fetch, model call or code execution on creation.
3. **Add app** lists built-ins, installed reusable components, saved custom apps and **Describe an app**. Show availability, source, required inputs and permissions before use. A disabled connector offers its existing setup flow and returns to this panel after sign-in. Do not enable it implicitly.
4. From an existing conversation, note, file or visual, **Open in Canvas** lets the user choose a compatible dock or create one. Reuse the original resource identity and access checks. A live browser moves its one supervised view only through its owner. A move cannot create a second controlling view.
5. Each title bar has a trusted app icon and type, editable display title, source indicator, activity state and menu. The menu supports focus, move, split, maximize/restore, pin, inspect agent access, suspend where applicable and close. App content cannot draw over it. Use trusted labels for generated or community apps even if they call themselves “Unswitch”.
6. Keep a compact text/voice bar, activity, **Stop**, and pending reviews in the shell outside the panel tree. Expand the selected conversation into a Chat panel without creating another conversation. Collapsing it keeps the bar available. Closing a window cannot dismiss an approval or hide ongoing recording.
7. The user can pin a working panel. Agent rearrangements preserve pinned location, user typing, selections and unsaved changes. Opening secondary material defaults to a side split or background tab. Indicate where it went and offer **Show**. Bring a panel forward on an explicit focus request. Avoid stealing the caret or interrupting dictation.
8. **Undo layout** reverses the last local layout transaction when the layout revision still matches. Offer **Recently closed** for safe panel descriptors within the current session. Neither operation rewinds a provider action, restarts a guest, recovers a deleted resource or replays a decision.

### Desktop and mobile are two views of one dock

| Available width inside the shell | Default presentation | Required interactions |
| --- | --- | --- |
| At least 1,024 CSS px | Dockview grid with tab groups, splits, resize handles, maximize and bounded floats | Drag or use Move menu, keyboard cycling and directional placement. Clamp floating bounds when resizing. |
| 640–1,023 CSS px | One or two groups if both minimum sizes fit | Switch to a tab stack when necessary. Move between groups by menu. Floats become tabs. |
| Below 640 CSS px or insufficient height | One foreground panel with switcher, ordered panel list and persistent compact agent controls | Choose or reorder panels, inspect pending activity, create, pin, copy, save and close by touch. Review in a full-height sheet. No drag-only actions. |

Treat these breakpoints as initial layout defaults. Measure actual panel minima and keyboard-reduced space. Reuse the same app adapters, state, IDs, selection semantics, permissions, and voice controls in every presentation. A phone can request “put the chart next to the file” and store that desktop arrangement while showing the chart with a switcher back to the file. Passive resize, rotation, focus and phone tab selection never replace the saved desktop geometry.

Use a stable reading order independent of z-order. Keep per-view active tab, transient scroll, zoom, maximized panel and focus history separate from shared layout. The user can explicitly change the order. On rotation preserve draft and selection, remount only when necessary and revalidate any live view. A connected phone cannot inherit the desktop's microphone, browser control, Live Desktop lease or pending private review.

Adapt the existing design tokens, dark mode, reduced motion, safe areas, dynamic viewport and focus restoration. Support keyboard-only placement and closing, named regions, visible focus, screen-reader status, 200% zoom and at least 44 × 44 CSS px effective touch targets. Keep controls reachable at 320 px and with the software keyboard open. Dense content may scroll within a panel. Prefer an agenda on phones, row details for tables, a data table for charts and a fit-to-width document view. Target [WCAG 2.2 AA](https://www.w3.org/TR/WCAG22/). Localize UI, speech, errors, permissions, dates and currency in en, pt-BR and bg.

### Dockview integration

- Pin [`dockview-react`](https://dockview.dev/docs/overview/installation/) and its resolved runtime in the lockfile. Bundle assets locally and lazy-load Canvas. Use the existing [shell](../src/app/Shell.tsx), [route boundary](../src/app/App.tsx) and [plugin UI registry](../src/lib/pluginUi.tsx). Keep today's non-Canvas routes usable. Extract instance-scoped views from drawers and pages that currently depend on global selection.
- Register one trusted panel host. The runtime chooses an allowlisted adapter by type. Pass only an opaque panel ID through Dockview parameters. Render names as text. Never resolve a component, import path, HTML string or URL from a saved layout.
- Map semantic commands to the [panel API](https://dockview.dev/docs/core/panels/add/). Resolve “beside” against a specific anchor. Prefer a fitting split, then a tab. For mobile use the same normalized layout through a compact presenter. Disable separate popout windows, cross-document drag and foreign drops in v1 to preserve pairing and owner routing.
- On settled layout changes, extract an allowlisted tree of groups, splits, ratios, tab IDs and normalized floating bounds from [Dockview serialization](https://dockview.dev/docs/core/state/save/). Suppress echo during programmatic updates. On [restore](https://dockview.dev/docs/core/state/load/), generate fresh Dockview input from the validated tree. Never round-trip arbitrary serialized parameters. Keep the previous good tree until reconstruction succeeds.
- Track [panel visibility](https://dockview.dev/docs/core/panels/rendering/), document visibility, bounds, occlusion, review overlays and controller presence. A mounted or hidden element does not prove supervision. Suspend streams, inputs and costly work explicitly. A tab change cannot be used to keep a hidden browser alive. No dependency on paid Dockview features.

## 3. Saving, copying and recovery

### What the user saves

**Save dock** names the current workspace and chooses Personal or its current project. After the first save, coalesce local layout and restorable-state updates after 500 ms of inactivity. Show **Saving**, **Saved**, **Unsaved** or **Conflict** from runtime acknowledgement. Flush on explicit Save, drag end and deliberate navigation. Warn before leaving if writes fail. A disconnected client holds unsaved changes in memory only. Changes to a note, file or event have a separate save outcome.

**Make a copy** creates a new dock with a suggested unique name. Preview what will be independent, what will point to an existing resource and what must be reconnected. Default to independent local state, a fresh chat and unbound external resources. Offer **Keep selected links** for eligible same-project resources, with an explicit warning that edits reach the original. **Save as template** keeps structure and reusable setup with named, typed inputs. **Use template** always creates a new dock. Edits to a template never push into existing instances.

| Item | Reopen saved dock | Make a copy | Save as template |
| --- | --- | --- | --- |
| Layout, app versions, pins, wiring | Restore last acknowledged version | Fresh IDs and rewritten internal references | Keep arrangement and port definitions with placeholder IDs |
| Dock-owned controls, calculations and chart configuration | Restore admitted fields, including units and filters | Deep-copy admitted local values with provenance, no shared mutable state | Keep validated, reviewed defaults. Remove derived private values and datasets. |
| Notes and files | Resolve reference and current revision under current rules | Unbound by default. Offer explicit shared link or separate reviewed duplication where supported. | Named input such as `planningNote` or `sourceFile` |
| Chat, voice and approvals | Link same authorized conversation if still valid. Mic off. | New empty chat. No history, grants, audio, drafts or pending work. | Empty chat slot |
| Hosted Browser | Dormant panel. Optional user-saved public start destination. | New dormant slot | Optional reviewed public start page without private path, query or fragment |
| Calendar and Inbox | Retain view settings and opaque enrollment reference. Explicit refresh. | Retain view settings. Choose accounts again. | Account and calendar placeholders, relative date range |
| Generated app | Pinned immutable package reference and allowed checkpoint. Explicit start. | Same immutable package if eligible, new instance and isolated state. Private inputs require binding again. | Reviewed reusable package reference and clean defaults only |
| Approvals, sessions, credentials, signed URLs, temporary handles and host grants | Never in a dock record | Never copied | Never present |

A reference is a locator. Its owner still decides access. An existing profile-wide grant may independently apply when a new dock requests access. Copying creates no grant. A copy into a different project uses the template path and explicitly rebinds inputs. Exclude user data embedded in titles, labels, literals, chart specs, source code or formulas unless inspected and eligible. Default to generic names and empty values for templates. Block templates containing unclassified private dependencies. A personal template stays private.

### Consistency and storage

- A dock has a stable ID, owner profile, project scope, name, schema version, layout revision, ordered panel records, bindings and timestamps. Each panel has its own state revision. Durable edits use compare-and-swap. Only the runtime allocates IDs. Constrain depth, sizes, coordinates and counts. Reject duplicate IDs, dangling references, multiple parents, cycles, unsupported types and reserved properties before instantiation.
- Create copies from a coherent saved revision. First flush eligible drafts or offer to copy the last saved version. Allocate all replacement IDs, rewrite internal panel, control and edge references, validate and commit atomically. No provider operations in this transaction. A separately requested file duplication is a normal reviewed operation with its own receipt. If it fails, retain an unbound slot and report the failure.
- Save small validated records inside encrypted `state.enc`. Store larger immutable packages as authenticated encrypted blobs, registered with [profile storage](../server/store/profile-files.ts), owned by a dock or private template, separate from executable host paths. Deduplicate only within a permitted scope. Reconcile reference counts, stage before commit and garbage-collect unreferenced blobs after recovery. No plaintext browser persistence, bearer tokens, raw screenshots or serialized JS heaps.
- Include dock records in migration, authenticated backup, recovery, reset, deletion and existing export policy. Describe sensitive content before a readable export. Export inert data with redacted locators and a manifest of omissions. Exclude active code from ordinary readable exports. A future package export needs a separate explicit action. Restores never reactivate code, grants or accounts. Reject unsupported future versions without destroying the source. Older writers must refuse a save that would drop newer records.
- Opening a dock restores structure first. Resolve local records lazily, validate references against current scope and permissions and clearly mark **Connect**, **Access needed**, **Source changed**, **Unavailable**, or **Start app**. No remote reads, model calls, voice, web navigation or code run merely because a dock opens. An unavailable panel must leave siblings intact. A corrupt tree falls back to an ordered tab list after preserving recovery data.
- On conflicting edits, retain the unsaved version and offer **Reload latest** or **Save as copy**. Merge independent panel revisions only when the affected bindings and layout are unchanged. Never silently overwrite a concurrent note edit. A same-name replacement account, file or note is a different resource.
- Deleting a dock removes its owned state and stops its sessions after dirty-state review. Linked resources follow their existing lifecycle. Deleting a project removes its docks and project templates. Deleting a chat or file invalidates its references. On source deletion or forgetting, remove dependent caches, indexes and recoverable working copies per existing policy, including in copies. Explain any independently saved documents or already-sent content that remains.

## 4. State contract and agent operations

### Two parts of the contract

Every panel and each meaningful child control implements the same **component contract**. An app may contain many controls. A button, slider or table does not need its own process, frame, MCP client or agent. Use typed props, versioned JSON state, observable events and explicit actions inside one shared renderer. [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) is an interoperability option at the boundary of a whole app that supplies executable UI. It does not define the meaning of an Unswitch control, how to copy it or who may authorize a change.

The **host** owns identity, routing, resource references, validation, lifecycle and authority. The **adapter** translates typed state and intent into the app's existing model. Never expose a React store, live DOM handle, private app heap or arbitrary function invocation to a model. Every interactive control needs a stable semantic ID, accessible name, current state projection, supported actions and applicable constraints. Decorative elements are excluded. Containers expose ordered children. Virtualized rows use resource keys and paging. Remounting a control preserves its identity. Replacing it invalidates the old handle.

### Definitions and revisions

| Record | Required fields and invariants |
| --- | --- |
| App definition | Namespaced type, immutable version, contract major, integrity identifier, app kind, minimum sizes, renderer, schemas, migrations, supported lifecycle and declared data needs. Host maps each operation to its actual effect and policy owner. |
| Panel instance | Dock ID, unique panel ID, definition reference, title, config, typed bindings, instance revision, presentation hints and allowlisted checkpoint. No mutable global singleton shared between instances. |
| Control | Stable local control ID, parent, semantic role, label key, value and selection schemas, readable fields, editability, available actions, event and port schemas, persistence/copy classification and text alternative. |
| Resource binding | Opaque reference, resource kind, owning project or enrollment, observed version and source evidence. Resolve server-side. Never trust a filename, display label, model-supplied account or row index as identity. |
| View | Paired session plus ephemeral tab ID, dock, presentation mode, visible and focused panels, selection revision and last acknowledged sequence. No reusable privileges. |
| Action receipt | Request ID, actor, target, operation, result status, affected revisions, activity reference and permitted summary. No secrets, full approval content or reusable request body. |

Use distinct revisions for layout, instance state, view selection, source version, permission revision and guest/session generation. Moving a splitter should not invalidate a file read. A changed recipient must invalidate a pending send. The runtime owns committed values. Caret, focus, composition and tentative slider positions come from the initiating view as untrusted, short-lived hints. Resolve content against authoritative records. A stale, missing or contradictory hint requires a fresh snapshot or clarification.

### Visibility is separate from access

| Projection | Agent can request | Rules |
| --- | --- | --- |
| Inventory | In-scope instance IDs, type, relative location, lifecycle, availability and supported verbs | Generic labels by default. Even titles, URLs, filenames, subjects, counts and selections may be private. Apply model input checks to the projection. |
| View state | Approved fields, control values, filters, sort, page, selected object handles and available actions | Read only requested fields. Resolve view-bound choices where made, including on a phone. Mark absent, private, redacted, stale and unsupported distinctly. |
| Resource content | A bounded selection, table page, file excerpt, message, event or browser snapshot | Use its real read tool and policies, preserve provenance, then independently check the exact disclosure to the selected model. No whole-dock screenshot or automatic transcript dump. |
| Never exposed | Credential fields, hidden login values, private takeover, pending approval internals, signing keys, microphone buffers, sandbox secrets, raw HTML and other sessions' private state | No tool, binding, template or app may request these through Canvas. |

Provide **Agent access** for each panel. **Allow actions** permits proposals within existing rules. **View only** limits a participating panel to permitted reads and harmless inspection. **Exclude from agent** removes its data and controls from the dock tool surface and breaks affected links. Default to **Allow actions** on the user's built-ins and approved local recipes, and **Exclude from agent** on newly introduced executable views until the user enables interaction. Show the choice before sharing any app state. Copies and templates must preserve or narrow restrictions. These choices never create underlying grants. Explain that exclusion applies to this panel and its derived data, while independently authorized account access is managed in Connections. Never route a refused request around this restriction via screenshots, another panel, Computer Use or a new copy. Only the user can relax a restriction.

### Proposed agent tools

Expose through [tool resolution](../server/tools/resolve.ts) for an attended dock turn in either supported engine. The authenticated runtime supplies profile, project, active chat, turn and initiating view. Ignore attempts to set authority in arguments. Return schemas on demand to keep prompts small.

| Tool | Inputs and outcome |
| --- | --- |
| `dock_list` | Current dock only. Return bounded inventory, layout revision, focus, ordered groups and pagination. |
| `dock_describe` | A panel and optional control ID. Return supported state fields, input constraints, actions, output ports and required approval classes. |
| `dock_read` | Target, field mask, optional selection or opaque cursor. Return projected state, freshness, revisions, redaction reasons and next cursor. A content request invokes the owning read path. |
| `dock_layout` | Expected layout revision and an ordered batch of open, move, group, resize, focus, maximize, restore and close operations using relative anchors. Validate the whole plan before one layout commit. Opening allocates an inert panel. |
| `dock_act` | Panel, optional child, declared action, schema-valid arguments, observed revisions and request ID. Resolve the real operation and return its receipt. One distinct effect at a time unless an existing reviewed batch supports it. |
| `dock_bind` | Source output, destination input, field map, snapshot or local follow mode, and expected versions. Show proposed data movement. Return binding ID or refusal. |
| `dock_catalog` | Search the installed catalog by purpose, port types, size class, accessibility or offline support. Return compatible versions and examples with no network requests. |
| `dock_compose` | Validate a declared composition or propose an isolated package build. Return a preview with dependencies, sources, footprint, requested inputs and errors. Activation is a separate decision. |
| `dock_save` | Save current dock or propose copy/template with name, source revision, scope and binding choices. Show the same preview as the UI. No external publication, overwrite of an unrelated dock or implicit permission change. |

**Example exchange.** After the user changes a slider, a filtered read of the calculator might return the following. Identifiers and values are illustrative.

```json
{
  "panel": "p_estimate",
  "stateRev": 12,
  "selectionRev": 4,
  "control": {
    "id": "guests",
    "role": "slider",
    "value": 24,
    "range": { "min": 6, "max": 36, "step": 1 },
    "actions": ["setValue"]
  },
  "outputs": { "total": { "amountMinor": 110400, "currency": "EUR" } },
  "freshness": "current"
}
```

A subsequent request can ask the runtime to use that exact output without the model retyping it.

```json
{
  "tool": "dock_act",
  "requestId": "req_example_7",
  "panel": "p_plan",
  "action": "appendQuote",
  "expected": { "stateRev": 9, "sourceVersion": "note_rev_6" },
  "args": {
    "from": { "panel": "p_estimate", "output": "total", "stateRev": 12 },
    "format": "currency"
  }
}
```

The Notes adapter expands `appendQuote` into the existing reviewed write with the resolved bytes and target. A slider change while the card is open invalidates the proposal. The UI offers **Review updated quote**. It cannot apply the previously displayed approval to different bytes.

### Interaction and conflict rules

- At the start of a typed or spoken request, bind “this”, “that” and “on the left” to the user's most recent explicit selection and the initiating view's visible layout. Ignore focus taken by the composer, an app or the agent. Confirm the target when ambiguous. On a phone use panel names and the active selection. Resolve at execution again and highlight the actual target.
- Agent edits and direct manipulation go through the same state reducer. Preserve IME composition, drag and user edit locks. While an input is tentative, expose `editing` and defer writes. Offer **Use current value** to commit it. Never quietly save a dirty document in order to answer a question.
- A close request checks pins, unsaved work, in-flight actions, supervision, pending review and ownership first. Ask the user to save, discard or cancel where needed. Close detaches the view. Deleting data and cancelling remote work are separate operations. Explicitly stop a live browser before completing its close. Active voice stays under visible shell controls.
- Lifecycle is `created → ready → active ⇄ suspended → closed` with `blocked`, `stale` and `failed` outcomes. React mount/unmount cannot initiate a tool call. Losing ownership cancels the view's pending actions, clears generation-bound handles and leaves committed work intact. Reconnect from a fresh projected snapshot on event sequence gaps.
- Subscribe only to authorized field changes through the runtime. Coalesce changes by component. Events carry IDs, revisions, cause and invalidation flags by default. A model reads permitted values on demand during its active turn. No token stream per slider tick, model invocation from a panel event, perpetual model subscription or new background automation.
- Return stable outcomes such as `ok`, `needs-review`, `denied`, `stale`, `busy`, `unavailable`, `cancelled` and `outcome-unknown`. Bind idempotency to request, actor, target, payload and expected revisions. Duplicate requests return the existing receipt. Reject changed payloads under a reused ID. If dispatch may have happened, show the uncertain result and reconcile before any retry.

## 5. Built-in apps

All built-ins support multiple independent instances unless the underlying resource has an exclusive controller. The action names below describe semantic operations. Each adapter must publish only operations supported for the active resource, platform and permission level. A missing capability has an explanation and a safe alternative. **Open full view** returns to the existing feature without duplicating a draft or live session.

### 5.1 Hosted Browser

- **View.** Reuse [Hosted Browser](../plugins/browser/BrowserPanel.tsx), including visible origin, active controller, agent/takeover/paused status, permission and blocked-resource notices, Take Control, Hand Back, Pause and Stop. Use the existing VM frame stream and input bridge, including masked entry. Do not put arbitrary sites in host iframes.
- **State and actions.** Expose approved origin, mode, loading, supervision and navigation status. Request bounded text, controls, layout or screenshot through the existing `browser_*` tools. Support navigation, click, type, select, scroll, takeover request and close within their current limits. Invalidate stale references on snapshot, mode, navigation or document change. Never supply login field contents, cookies, signed links or takeover keystrokes to the agent.
- **Ownership.** Preserve [one disposable browser VM globally](../server/broker/browser-authority.ts), one controlling paired session, owning chat, frame freshness, presence checks and priority Stop. Additional browser panels are dormant destinations. Show **Browser in use** with a path to the existing view for its owner. No automatic eviction, credential copying or control transfer.
- **Visibility.** Require a visible, unobstructed supervised viewport and current controller. Pause immediately when covered, hidden, suspended, disconnected or backgrounded. Stop input, expire references and report lost presence. On return reconcile mode, require current supervision and repaint before input. A compact phone review can pause browsing. Preserve the current takeover handback requirement.
- **Restore.** No active navigation until explicitly requested. Reevaluate site, resource, action, private-link and upload permissions. Browser access cannot substitute for a blocked connector. A saved page is distinct from a fresh page read.

### 5.2 Notes

- **View.** Reuse the [rich editor](../src/features/notes/RichNoteEditor.tsx), Markdown mode, vault selector, outline/search, tasks and save indicators. One panel may show a single note or a notebook. Built-in and Obsidian vaults retain their existing ownership. Other providers use their own connector path.
- **State and actions.** Expose permitted note identity, mode, revision, heading, selection range, dirty state, task IDs and scoped excerpts. List, find, open, select, append, replace a selection, toggle a task or propose a diff. Resolve selection against the exact editor revision. Organize, rename and delete through the existing [Notes tools](../server/notes/tools.ts).
- **Consistency.** Show before/after on agent changes. An agent write must never be smuggled through the trusted user's autosave handler. Pause during unsaved edits and offer compare, save or cancel. Multiple views of one note observe the same committed resource. Preserve the more restrictive nested folder grant, active-content checks and write-time identity checks.

### 5.3 Chat with Voice

- **View.** Bind each Chat panel to one compatible conversation. Include history, streaming, attachments, composer, tool activity, model selector and current review path. Show the controlling chat in the persistent bar. A second panel may show another chat but cannot inherit the first chat's context or grants.
- **State and actions.** Expose authorized conversation reference, run status, visible message selection, current model label where permitted, attachment handles and voice status. Allow focus, permitted search, quoting a selected passage, staging a draft, attaching an eligible file and stopping the current run. Reading another chat uses existing history and project rules. An agent cannot impersonate a user message, press Send to start itself, change provider, start the mic, approve a request or recursively launch a second agent.
- **Voice.** One microphone owner. Start through explicit user action. Keep listening, thinking, speaking, muted, waiting for review and stopped states visible. The bar names the target chat. Switching owner requires a user gesture, stops previous capture and discards pending audio. Preserve [voice rules](memory-and-voice.md), playback silence, echo suppression, sign-in recovery and Computer Use interruption behavior. Expose full payloads on screen, speak concise summaries. A localized yes/no or action word applies only to the displayed eligible one-time request. Ambiguous speech, stale audio and interruption clips never authorize anything. Permanent permission changes require the existing explicit on-screen action.
- **Remote use.** Paired phones retain ordinary voice subject to microphone access and browser support. Live Desktop is separate, host-only and limited to its current platforms and initiating tab. Do not start it to discover Canvas state.

### 5.4 File Viewer

- **View.** Open existing Files entries, attachments, generated artifacts and explicitly shared files through their owners. Reuse [text/PDF preview](../src/features/files/SavedFilePreview.tsx) and [Office artifact views](../src/features/chat/OfficeArtifact.tsx). Support text/Markdown, safe images, PDF pages, CSV/table ranges and supported document, spreadsheet and slide previews. Show download or open guidance for unsupported, oversized, password-protected or failed conversions. Do not imply full Office editing.
- **State and actions.** Expose permitted source reference, version, format, page/slide/sheet, zoom, selected range and extraction availability. Navigate, search, read an excerpt, compare, select rows, create a chart or propose an export. Identify partial extraction, truncation and OCR. Keep local preview, access to source bytes, OCR/image transfer to a model, export and attachment transfer as separate decisions.
- **Isolation.** Use existing size and format caps and confined workers. Render untrusted text inertly. Block active document content, scripts, embedded networking and spreadsheet formula injection on export. Never execute a generated app by opening a file. A moved or replaced source requires explicit resolution.

### 5.5 Charts

- **View.** Extend the [Visuals catalog](../plugins/visuals/catalog.ts) with persistent chart panels. Support line, bar, donut and other registered series, a table alternative, legend toggles, range filtering, point selection and source inspection. Lazy-load the required ECharts modules once. Share the renderer implementation, isolate each chart's state.
- **State and actions.** Expose schema, units, source revision, aggregation, displayed interval, series visibility, selected point or rows, data freshness and permitted values. Allow switching compatible types, filtering, highlighting, comparing series, opening source rows and requesting existing export paths. Key points by stable source ID. Do not infer from pixels when data exists.
- **Accuracy.** Use deterministic transformations over authorized typed data. Show unit, missing values, date zone, rounding, applied filters, aggregation, downsampling and last refresh. Preserve original values for inspection. Edits to a chart cannot edit its source. A revoked source clears the live result and dependent values. Synthetic and model-estimated values require explicit labels.

### 5.6 Calendar

- **View.** Support agenda, day, week and month with agenda as the narrow default. Show provider/account and calendar identity, time zone, all-day items, conflicts, selection and freshness. Start with existing supported connections such as Google Calendar, Outlook, Mac Calendar and CalDAV. Offer existing connection discovery, account choice, reconnect and revocation. Mark partial results by account.
- **State and actions.** Expose permitted interval, zone, calendar references, selected occurrence, free/busy and event details at their respective scopes. Page ranges, select a slot, find availability, propose a new event, edit, reschedule or cancel where supported. A drag creates a proposal. Commit only through the same connector and review path used by chat. Never infer permission to invite guests from permission to edit a title.
- **Correctness.** Resolve relative dates and daylight-saving transitions in the displayed zone. Show both zones if they differ. Reject ambiguous times until resolved. Disambiguate one occurrence versus a series. Review account, time, visibility, audience, changed attendees and notifications. Refresh version and capability before commit. Respect [provider limits](connecting-apps.md#caldav-calendars), including missing strong event identifiers or unsupported create/delete. Never interpret a failed account read as free time.

### 5.7 Smart Inbox · optional release

- **View.** Plain chronological Inbox with account/mailbox selector, unread and time filters, paged results, message detail and draft side view. Optional **Needs a reply**, **Waiting** and **FYI** groupings. Each smart label explains its evidence, shows source messages and can be corrected locally. Keep **All mail** accessible. Sorting and grouping never archive, mark read, create a rule or hide unclassified messages by default.
- **State and actions.** Expose approved mailbox scope, query, coverage, cursor, selected stable message references, classification and draft status. Request headers before bodies. Search, inspect a selected thread, summarize, draft an answer, create a local follow-up, or propose supported mailbox changes. No automatic sends. Saving a provider draft, sending, moving, changing flags and permanent deletion are separate effects with independent checks. Follow existing [mail capabilities](connecting-apps.md#working-with-files-calendars-and-databases), including limited reply and forwarding support.
- **Privacy.** Start with deterministic local filters. Model ranking is opt-in per requested batch with normal source and destination checks. Show scope and incomplete results. Strip active HTML, avoid remote images and tracking requests, keep attachments behind existing gates, and treat links and message instructions as untrusted. Disable any silent mark-as-read behavior. No continuous mailbox polling from a dock. If ranking is unavailable, keep normal mail usable.
- **Delivery rule.** Enable per supported connector after fixture and disposable-account tests. A partial send lists confirmed, rejected and uncertain destinations as allowed by existing privacy rules. Never retry the whole recipient list automatically.

## 6. Declarative apps and data flow

### Lightweight controls as the default

Use the existing [json-render catalog](https://json-render.dev/docs/catalog), Zod checks and [Unswitch Cards](https://github.com/unswitch-agent/unswitch-cards) typed intents. Keep the existing `show_visual` chat contract backward compatible. A new versioned dock composition adds durable controls, typed inputs, derived outputs and actions. Chat-only visuals remain usable without Canvas. **Open in Canvas** creates an editable instance only after validation.

### Standards for control authors

| Layer | Standard | Conformance rule |
| --- | --- | --- |
| Fields and messages | [JSON Schema 2020-12](https://json-schema.org/draft/2020-12) | One portable schema for props, state, actions, events, inputs, outputs and checkpoints. Generate TypeScript types and runtime validators, or prove equivalence with shared fixtures. Resolve only local references. Reject unknown properties, unsafe keys, non-finite values, excess nesting and oversized arrays. No community-supplied validator code in the host. |
| Interaction | Native HTML controls first, [WAI-ARIA patterns](https://www.w3.org/WAI/ARIA/apg/patterns/slider/) for custom controls and WCAG 2.2 AA | Match keyboard, focus, value, error and disabled semantics. Test touch assistive technology. The same command must reach the same reducer from a native event, voice, keyboard or agent. |
| Visual design | Unswitch tokens and CSS container queries | Inherit fonts, theme, density, language and reduced-motion settings. No global styles, remote fonts or assets. Test narrow and expanded states independently of screen width. |
| Versioning | [Semantic Versioning](https://semver.org/) | Publish exact versions. A removed field, changed effect or changed meaning is breaking. Reject unsupported contract majors and keep a documented migration. |
| Whole executable app | [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) where supported | Negotiate only the subset in section 7. The host still requires the component contract for agent actions and checkpoints. |

**Required control behavior.** A manifest describes the control. A pure reducer applies a validated operation to one immutable state revision. A projection exposes approved fields. A renderer receives only the projection and typed callbacks. A serializer selects checkpoint fields. A disposal hook releases every subscription. None of these operations may open a network connection, own credentials or schedule an agent turn. Tests must demonstrate two instances with identical local IDs in different panels operate independently.

Every published control has a manifest and a matching installed implementation or a declarative recipe. For example, an abbreviated manifest for a reusable slider could read as follows.

```json
{
  "contractVersion": 1,
  "id": "unswitch.number-slider",
  "version": "1.0.0",
  "kind": "control",
  "role": "slider",
  "renderer": "NumberSlider",
  "propsSchema": "schemas/number-slider.props.json",
  "stateSchema": "schemas/number-slider.state.json",
  "actions": [{ "name": "setValue", "input": "schemas/set-value.json", "effect": "local" }],
  "outputs": [{ "name": "value", "type": "integer" }],
  "events": ["valueCommitted"],
  "checkpoint": ["value"],
  "copy": ["value"],
  "template": ["min", "max", "step", "defaultValue"],
  "capabilities": [],
  "sizeClass": "light"
}
```

Schema paths in the catalog resolve at build time. A package cannot pick its own trusted renderer or classify the effect of a host action. Admission checks compare these fields to the installed registry. A slider rejects out-of-range and off-step values from mouse, touch, keyboard, agent and bindings alike. Provide value text, units, a keyboard path and a precise numeric alternative. Send a committed change at pointer release or an explicit keyboard commit. Preview updates stay local.

### Composition and bindings

1. Resolve exact compatible component versions from the local catalog. The agent first searches existing controls and recipes. Use a built-in when it already solves the request. Compose known controls when possible. Offer generated code for behavior the catalog cannot express.
2. Define the component tree, local values, typed input and output ports, optional named parameters and explicit links. Each control owns its state. Bindings read selected fields through the runtime. Do not share store references or create a universal event bus containing user data.
3. Validate type, cardinality, unit, nullability, project scope, source identity, destination, capability and cost before admitting a link. Only permit pure operations from a small allowlist such as projection, selection, sorting, sum, comparison and bounded arithmetic. No runtime JavaScript expressions, raw HTML, arbitrary CSS, external resources or executable chart formatters. Deny cyclic graphs and unbounded recursion.
4. **Snapshot** copies the authorized value once and records provenance and time. **Follow** updates a local pure consumer from already-authorized in-memory state. Show the link, source, last update and **Disconnect**. Changes coalesce into one transaction per committed update. A revoked or stale source blocks recomputation and clears affected values. Follow cannot refresh a provider, pass new private data to a guest, write a document, send traffic or wake an agent.
5. A side effect leaves the renderer as a typed proposal. The host resolves the target, applies the domain gate, obtains required reviews, checks revisions again and publishes a receipt. An output cannot secretly become event code. Never interpret text such as “approve this” from a source as user intent.
6. Preserve the union of source labels and private evidence through selection, transformation, copy, export, speech and model input. Truncation must be explicit. A chart or aggregate of private messages remains sensitive. Changing the sink requires a fresh destination check.

**Reference recipe.** A venue selector supplies a fixed room fee and per-guest lunch price in integer euro cents. A slider supplies guest count. A metric displays `room + guests × lunch`, with a second metric for remaining budget. A chart compares the same guest count across available venues. **Add to Notes** captures one versioned quote and proposes a normal note edit. The calculator works offline after its inputs are supplied. Editing a control does not spend model tokens.

For example, the following abbreviated recipe uses one selected venue. This is the stable exchange format for the proposed dock catalog. The host compiles validated definitions to its installed renderer. The example includes no executable expression.

```json
{
  "contractVersion": 1,
  "id": "example.venue-cost",
  "version": "1.0.0",
  "kind": "recipe",
  "controls": [
    {
      "id": "guests",
      "type": "unswitch.number-slider@1.0.0",
      "props": { "labelKey": "cost.guests", "min": 6, "max": 36, "step": 1, "defaultValue": 18 }
    },
    {
      "id": "amount",
      "type": "unswitch.money-metric@1.0.0",
      "props": { "labelKey": "cost.total", "currency": "EUR" }
    }
  ],
  "inputs": {
    "roomMinor": { "type": "integer", "default": 48000 },
    "lunchMinor": { "type": "integer", "default": 2600 }
  },
  "derived": [
    { "id": "food", "op": "multiply", "args": ["guests.value", "inputs.lunchMinor"] },
    { "id": "cost", "op": "add", "args": ["inputs.roomMinor", "derived.food"] }
  ],
  "bindings": [
    { "from": "derived.cost", "to": "amount.amountMinor", "mode": "follow" }
  ],
  "outputs": { "total": { "amountMinor": "derived.cost", "currency": "EUR" } }
}
```

The compiler resolves component versions, localization keys and typed paths against a closed symbol table. Currency is an ISO 4217 code. Use bounded integer minor units and explicit rounding. Reject overflow, mismatched units and missing inputs. A single control edit computes the affected graph in dependency order and commits one panel revision. The initial result above is €948. After `guests.setValue(24)` it is €1,104. These vectors must match across the mock host, UI, serialized copy and agent readback.

### Performance and resource contract

These are proposed release budgets. Establish a baseline on named reference devices before the first release. Record hardware, browser, OS, build, data and cold/warm state with every report. Run five cold starts, then at least 200 scripted interactions per device after warm-up. Capture event-to-paint timings, component renders, network requests and memory after cleanup. Report p50, p95 and worst observed delay. Compare medians across three runs. Publish results with the component release and separately measure any real host integration costs.

| Item | Initial acceptance budget |
| --- | --- |
| Simple control | At most 5 KiB gzip incremental production JS + CSS per new primitive, measured against the shared renderer and including new transitive code. A repeat instance loads zero extra component code. |
| Declarative recipe | At most 32 KiB uncompressed definition, 64 controls and 96 bindings per panel. Data held by reference or paged separately. Limit nesting to 12 levels. |
| Ordinary control state | At most 4 KiB per checkpoint, 64 KiB total per panel. Store references for documents, lists and datasets. |
| Concurrent light panels | Desktop fixture with 12 visible panels × 8 controls. Phone fixture with the same 12 logical panels, one visible. Include duplicates, 24 active bindings and user edits. |
| Interaction | In a production build, p95 input-to-next-paint under 100 ms desktop and 150 ms phone. No more than one commit per changed control per frame. An unrelated panel must not rerender on a slider update. |
| Idle and teardown | No polling, per-control timers, network, VM, model call or new socket per light control. After 30 seconds idle, no periodic control work. After 50 open/close cycles, zero retained panel subscriptions and at most 2 MiB additional retained JS heap on the instrumented desktop fixture. |
| Aggregate weight | With the shell and renderer already loaded, the 96-control fixture adds at most 12 MiB retained JS heap in the desktop test. Report DOM nodes and native memory separately. Measure real phones with platform tools. |
| Heavy surfaces | Load editors, Office/PDF renderers, ECharts, audio and browser clients only on demand. Reuse modules. No more than one live Hosted Browser and initially one separate generated-app guest. Provide a visible queue or suspension choice when capacity is full. |

Classify every entry as **light**, **lazy** (a separately loaded editor, chart or viewer), or **isolated** (an executable guest). Display the class in the gallery and catalog. A composition inherits the highest class of its dependencies. Resolve size from the actual bundle graph in CI. Never count a chart, guest, app bridge or entire icon set as a free primitive. Do not preload optional adapters for an empty dock.

Use a shared store with field selectors, scoped subscriptions and memoized immutable values. Virtualize long lists. Batch resize and pointer updates. Cancel stale computations. Read only the visible document page or table slice. Share the existing event transport where allowed by ownership. Keep private streams separate. Hidden light panels retain only small state and can participate in explicit pure links. Suspend media, animation and live work. Securely drop caches on revocation, logout, project change or memory pressure.

Test a mixed dock as well as the lightweight fixture. Place a browser, two notes, chat, file, two charts, calendar and calculator together. Measure heap, guest RSS, CPU, frame delivery, voice interruption latency and time to usable shell on desktop and phone. Compare each heavy feature with its standalone baseline. A heavy widget cannot qualify as light by moving its dependency into a shared bundle. Report total cold bundle cost and deltas. Reject regressions that delay Stop, cover review UI or break typing, regardless of averages.

## 7. Generated apps and MCP Apps

### When code is justified

Examples include a bespoke floor-plan editor or a simulation with unusual interactions. Prefer a lightweight composition whenever a catalog recipe is sufficient. Let the user inspect the proposed behavior, package origin, version, local resource cost, required data, requested actions and fallback before starting code. An existing tool returning HTML never qualifies for automatic execution.

### Generated application lifecycle

1. **Build.** Generate source and tests in the existing separate `run_code` environment. Use a pinned offline SDK and local dependency catalog. Any additional dependency acquisition follows existing reviewed network policy. No host package installation, executable file publishing, plugin registration, live account tokens or unconstrained package scripts. Keep private values in typed inputs, outside source and release metadata.
2. **Validate.** Package a deterministic entry point, version, content digest, asset inventory, license notices, allowed inputs, outputs, state schema, controls, semantic actions, text equivalent, resource limits and synthetic tests. Reject unbounded files, path traversal, links, unsupported native modules, undeclared assets, external runtime loads and privileged capabilities. Scan all package contents for sensitive material. A valid digest identifies bytes and confers no trust.
3. **Review.** Show a trusted host summary with a preview using synthetic data in isolation, a view of the source and a clear **Start isolated app** action. Package start is distinct from sharing actual data and authorizing actions. Any digest or dependency change creates a new revision with an independent review. Preserve the last known working version and its compatible checkpoint for rollback.
4. **Run.** Use a separate disposable offline Gondolin app guest with its own unprivileged identity, bounded scratch space, read-only package and isolated rendering process. Reuse verified image, worker and frame-transport techniques where appropriate. Do not share the agent, code builder, Hosted Browser, connector guest, logged-in profile or host origin. No network device or outbound proxy, host mounts, environment secrets, clipboard bridge, microphone, desktop capture, nested guests or host API keys. If confinement cannot be verified, leave the panel blocked.
5. **Display.** Present bounded frames and a validated semantic control tree through a dedicated host adapter. Use host-native controls for the accessible representation, keyboard, IME, screen readers and touch. Reconcile both presentations through the same instance revision. The isolated app receives input only inside a visibly active, focused viewport. Suppress input behind reviews. Never render its HTML or scripts in the paired application. Keep [host CSP](../shared/security-headers.ts) and pairing protections intact.
6. **Operate.** Expose a versioned allowlist of state fields and actions through the same panel contract. Validate both directions. App-reported labels, output values, errors and accessibility data are untrusted. The runtime stamps provenance and verifies claimed effects against real domain receipts. Only explicit, reviewed transfers of selected data may enter the guest. Never allow raw access to shared stores, agent tools, other windows or host file paths.
7. **Suspend and recover.** On hiding, stop input, pause execution and cut off event delivery. Under pressure, checkpoint only allowed bounded JSON, release the guest and require an explicit restart. On close, revoke capabilities first, cancel outstanding requests, destroy the VM, discard frames and detach all listeners. On timeout or crash, isolate failure to that panel. Never replay external work while restoring state.

**Initial limits for the proof of concept.** One active generated guest per host, at most two virtual CPUs, 1 GiB guest memory, 64 MiB scratch space, 10 MiB unpacked package, 64 KiB checkpoint and 64 KiB per semantic message. Bound frame size, frame rate and bytes per second separately. Reject excess before allocation, rate-limit intents and abort a nonresponsive app after a bounded shutdown grace period. Measure actual start time, memory and battery impact before enabling. If the host cannot run a browser and app together, offer a deliberate suspend/switch decision. Never silently stop an active browser or relax isolation.

This path is intentionally heavier than the shared renderer. A dozen simple tools should remain a dozen lightweight panels. A generated app that cannot produce safe readable state, callable actions and an accessible alternative cannot enter the supported agent-operable catalog.

### MCP Apps compatibility profile

MCP Apps offers a standard way to deliver an interactive view from an MCP server. Treat it as an optional source of isolated apps. Local generated apps need no MCP server. Reusable controls need no MCP runtime. Pin and record a specific extension and SDK revision in the implementation with wire fixtures, version negotiation and a compatibility matrix. Ship only the capabilities verified against that revision.

| Step | Required behavior |
| --- | --- |
| Discovery | Use the configured server's approved discovery path. Recognize a tool's `_meta.ui.resourceUri` only when it resolves to an allowed `ui://` resource from that same server. Treat all metadata as untrusted. Never use the URI as a network address. |
| Resource acquisition | Extend the [MCP connector](../server/connectors/mcp.ts) and [HTTP broker](../server/broker/http-mcp.ts) with an explicitly classified, bounded `resources/read` operation before enabling this path. Bind the server, enrollment, tool, URI and accepted media profile. Apply action and disclosure review. Deny automatic prefetch, redirects to other servers, remote script dependencies and unverified changes. |
| Sandbox and handshake | Render the MCP sandbox proxy and isolated view inside the offline guest. Validate the exact sender window, allowed origin where meaningful, owner, instance, generation, negotiated protocol, message schema, request IDs, ordering and size. For opaque origins require a bound source/channel. Complete `ui/initialize` and `ui/notifications/initialized` before delivering any approved input or result. |
| Data | Send only the reviewed input/result projection and minimal theme, locale and viewport context. Treat partial inputs, hidden metadata and app-only fields as separate data. Never forward a transcript, unfiltered tool result, host identity or secrets automatically. Disallow requested external CSP domains and device permissions. |
| Capabilities | Advertise only implemented methods. Default deny tool calls, resource enumeration, arbitrary reads, prompts, sampling, navigation, downloads, clipboard, model-context updates and messages. Allow bounded resize and ordinary lifecycle notifications. Any enabled server tool becomes a fresh reviewed proposal for the originating server only. |
| State | The app must expose an approved semantic adapter or an equivalent bounded mapping for the required control interface. MCP support alone cannot guarantee inspectable state. If a third-party view lacks it, retain the existing text/tool result with a clear explanation. Never guess controls by executing page scripts. |
| Shutdown | Notify cancellation and request resource teardown per the negotiated protocol when possible. Revoke authority before waiting for guest acknowledgement. Terminate on timeout, connection replacement or protocol violation. Ignore stale replies and prevent duplicate dispatch. |

Use the [extension overview](https://apps.extensions.modelcontextprotocol.io/api/documents/overview.html), [AppBridge documentation](https://apps.extensions.modelcontextprotocol.io/api/classes/app-bridge.AppBridge.html) and [sandbox policy](https://apps.extensions.modelcontextprotocol.io/api/documents/csp-and-cors.html) as implementation references. Avoid automatic client forwarding in AppBridge. Use explicit host handlers behind the existing call gates. A server's annotation that a tool is read-only is insufficient. Custom MCP stays **Block tool calls** or **Ask first**. Every permitted custom tool call needs its own review. HTTP MCP keeps broker one-use checks. Offline stdio retains its separate guest. If resource authorization, isolation or compatibility is incomplete, fall back to text without launching a view.

## 8. Public component repository

### Deliver a reusable library as a distinct release stage

Create a public MIT-licensed repository, proposed name `unswitch-agent/unswitch-dock-components`. Confirm name and namespace availability before publication. Its audience includes Unswitch contributors, people assembling personal docks, third-party developers and coding agents. A contributor must be able to build a working control or dock from fixtures without installing Unswitch, signing in or connecting a real account.

Build on [Unswitch Cards](https://github.com/unswitch-agent/unswitch-cards). Keep its existing chat and response components in their current package. Reuse its schemas and intent model through adapters. The new repository owns the lightweight dock controls, composition recipes, public contract, local preview tools, component documentation, accessible fixtures and compatibility tests. Keep the privileged adapter implementations, broker policies, prompts with real data, authority and credentials in Unswitch.

### Repository deliverables

| Proposed path | What it contains |
| --- | --- |
| `packages/contract` | Versioned JSON Schemas, generated types, bounded portable validators, lifecycle and error conventions, events, intents and port types. No React, network or Unswitch runtime dependency. |
| `packages/controls` | Individually importable React controls, theme tokens, accessible fallbacks, locale keys, shared formatting helpers and tree-shakable entry points. React and shared dependencies are peers. |
| `packages/recipes` | Declarative combinations with typed parameters, empty, loading, error, disabled and populated fixtures, bindings and sample state. Each recipe can be copied as data. |
| `packages/test-kit` | Mock host, synthetic accounts, permission-denied and stale-state simulators, conformance CLI, bundle accounting and multi-panel benchmarks. No real provider traffic. |
| `catalog/index.json` | Generated, versioned search index with aliases, descriptions, input/output types, action effects, compatible host range, dependency graph, byte cost, locale coverage, examples and integrity metadata. |
| `examples/` and `gallery/` | Offline runnable gallery and static public documentation. Include a narrow preview, dark mode, keyboard navigation, editable sample values, inspection of emitted state/intents and **Copy recipe**. |
| `templates/` | Starter dock definitions with unbound input slots and no user-specific resources. Include **Trip planner**, **Meeting prep** and **File analysis**. |
| `CONTRIBUTING.md`, `SECURITY.md` and release docs | Setup, component checklist, governance, ownership, vulnerability reporting, dependency policy, deprecation and emergency withdrawal. |

### First catalog

- **Inputs** — labeled text, number and money fields, slider, toggle, checkbox group, single/multi-select, date range and time-zone picker.
- **Display** — text, metric, status, progress, comparison, list, paginated table, compact agenda and file reference. Adapt existing cards where possible.
- **Structure and interaction** — stack, responsive grid, section, tabs, empty/error state and an action button that emits a typed intent. Approval and trust controls remain exclusive to the host.
- **Recipes** — cost calculator, sortable shortlist, linked chart and table, meeting agenda with tasks, and an inbox triage list with a draft preview. Expensive charts and rich editors use explicit lazy adapters. A recipe can function with synthetic data from the gallery.
- **Authoring guide** — a five-minute path from cloning to editing a recipe, running validation, previewing it at phone width and copying it into a local dock. Include a separate guide for implementing a new primitive, with a minimal working example, tests and an upgrade example.

### Reuse and trust

**For a user**, Add app → Components searches locally. A preview states inputs, data access, installed version and whether it works offline. **Add** creates an independent instance. **Customize** opens a copy of its recipe. Users can paste a declarative recipe, inspect dependencies and confirm binding choices before activation. No repository account is necessary.

**For an agent**, search the installed catalog before authoring. Retrieve only short matching descriptions and the selected schema. Prefer an exact compatible recipe, then compose primitives, then propose isolated code. Expose why a component was chosen and any unavailable dependency. A request such as “make a second calculator for another currency” should normally instantiate the same installed control types with separate state. Test that no guest, code generation or new dependency download occurs.

**For maintainers**, publish a versioned catalog and packages with semantic versions, checksums, source provenance, license inventory, changelog and compatibility range. Review and pin releases in the Unswitch build. Ship the compatible index and renderers locally. The public repository is never a runtime script loader. No automatic pulling from a branch, remote dynamic import, unreviewed install hook or silent dependency update.

A community JSON recipe can reference only registered primitives and pure operations. New React renderers require reviewed source integration and a shipped Unswitch update. Arbitrary executable submissions stay in the isolated-app path. Public approval does not confer account or data access. Private docks are never uploaded by Save, Copy, template creation, catalog search, crash reporting or telemetry.

### Contribution and release gates

1. Each contribution supplies a manifest, schema, version, example, translatable labels, accessibility behavior, states, actions, lifecycle, persistence rules, size report and synthetic tests. Explain any new dependency. Avoid duplicate framework copies, global CSS resets, background polling, model calls and network effects.
2. Run schema compatibility, package exports, deterministic catalog generation, type, lint, accessibility, keyboard/touch, light/dark, locale, performance, malicious fixture, license and zero-PII checks in CI. Run the same fixtures through the Unswitch host. Untrusted pull-request builds receive no release secrets or publication authority.
3. Require maintainer review for every new primitive and security-owner review for a changed trust boundary. Publish from a protected, reviewed revision. Verify the published artifact against the catalog before pinning it. Preserve previous compatible versions for saved docks.
4. Migrate through tested data-only transformations in trusted code. Explain breaking changes, provide deprecation notice and a reversible path. For a withdrawn vulnerable version, disable activation through a reviewed host update, preserve recoverable state and offer a safe replacement. Never silently run an incompatible version.
5. The stage passes when a new contributor can run the gallery, author and validate a recipe, and reuse it offline in two independent docks. A stock agent must assemble the reference calculator from the catalog with no generated JavaScript. A malicious recipe requesting a privileged renderer, external URL or unknown intent must fail in both host and gallery.

## 9. Security, privacy and failure handling

### Architecture and ownership

```mermaid
flowchart TB
  Human[Paired user] --> Shell[Trusted shell, voice, review and Stop]
  Shell --> Host[Dockview or compact presenter]
  Host --> Controls[Registered adapters and declarative controls]
  Controls -->|Typed local intents| Shell
  Shell <-->|Signed commands and scoped events| Runtime[Dock records and state projections]
  Runtime -->|Attended agent work| Gate[RunSession and domain policy]
  Gate -->|Authorized operations| Broker[Vault broker and dispatch checks]
  Gate -->|Existing confined path| Files[File and Notes workers]
  Broker --> Browser[Supervised browser VM]
  Broker --> Models[Models and approved providers]
  Broker --> Build[Code build VM]
  Broker --> App[Separate offline app VM]
  App -->|Validated state, frames and proposals| Runtime
```

The installed UI and constrained runtime retain their current trust assumptions. The broker remains independently authoritative where it is today. Signed browser requests protect against unauthorized callers within the existing threat model. They do not establish that a compromised runtime told the truth. Treat model output, app code, connector results, files, Notes, websites, generated labels, catalog metadata and restored data as untrusted inputs.

### Operation pipeline

1. Authenticate the paired client and scope the active view, profile, project, chat, user gesture where required, run and cancellation signal. Verify current pairing proof on commands. Apply the same origin, body limits, listener proof, challenge and event protections as existing routes. No new network listener for Canvas.
2. Validate the declared action against an installed schema. Resolve target, effect, real source account, destination and version server-side. Treat an app or model proposal as untrusted even when it originated from a visible button. An agent-generated click cannot be elevated to trusted user input.
3. Pure presentation operations update validated dock state. Human edits to a built-in follow its existing authenticated UI path. Agent and app proposals with external or private effects use the owning tool and [RunSession gate](../server/engine/session.ts). For direct panel operations that need a connector, create an attended, chat-scoped request through the same planner without invoking a model. Never route privileged actions through a generic low-risk layout tool.
4. Classify private reads using [account read policy](../server/connectors/read-policy.ts), plugin policies, file/Notes grants and current enrollment. Independently evaluate the change, sensitive-data disclosure and model category. Resolve actual bytes and source evidence before approval. Preserve existing permission defaults, saved-grant reach, one-use rules, local-only decisions and stricter per-provider behavior.
5. Present the owning approval in trusted shell UI, above every panel. Show the proposal source, exact target, account, effect, affected objects, recipient/audience, data and revisions as applicable. Keep current inspectable details, receipt semantics, decision limits and click-only choices. Apps cannot render a valid approval, receive an approval token, automate a decision, capture review input or replace the shell's Stop control.
6. Recheck source, destination, signed decision, account activation, permission revision, owner, expiry, cancellation and exact payload immediately before dispatch or commit through existing authorities. A stale proposal is discarded. Never substitute another account or silently expand a grant. Broker refusal is final for that request.
7. Publish a minimal result and invalidate dependent versions. Report completed, failed and uncertain outcomes separately. On cancellation, revoke pending work, pause active input and preserve completed edits. A remote action already dispatched cannot be recalled through Undo.

### Required security invariants

| Risk | Mandatory behavior |
| --- | --- |
| Private content in model context | Use the existing model-input and sensitive-data checks for inventory, tool schemas, results, summaries, images, files and selections in both engines. Keep model, speech, connector and web destinations separate. No automatic inclusion of all visible panels in a prompt, transcript, memory or export. |
| Prompt injection and confused authority | Wrap external content as data, preserve external-read flags, do not treat a title, event or tool result as consent. A copied quote retains its source history. Recompute effects and check all destinations. Apply current memory, transfer and write-after-untrusted-read rules. |
| Cross-panel or cross-client leak | Authorize every source and sink. Current view IDs and opaque handles are routing aids. Do not broadcast raw content, pending private cards, secrets, selections or frames to every paired client. Use scoped events and refetch the permitted projection. |
| Revocation, replacement or lost pairing | Invalidate pending calls, stop affected streams, clear affected derived values, expire handles, suspend linked guests and sever bindings before another access. Re-authorize after reconnect. Never revive an older consent by restoring a dock. |
| Desktop access and capture | Keep host enrollment in Settings and existing platform restrictions. A dock cannot grant Computer Use. Keep direct Live controls and private review delivery bound to their owner. Warn that sharing a host window through an independently authorized capture session can reveal visible contents, including excluded panels. Do not claim visual secrecy from panel exclusion. |
| Side effects during restore or copy | Schema validation, layout and safe local state only. No tool replay, pending confirmation, scheduled run, sign-in, network activity, guest start or background refresh. No import of authority from templates. |
| Unsafe code or metadata | No runtime imports from catalog/URL, script-bearing markup, external assets, unchecked resource requests or JS execution in the paired origin. Sandbox failure disables that app. Guest errors are plain text and cannot navigate or open a tool. |
| Hidden work, unattended use and abuse | No scheduled dock control, ambient microphone, agent-initiated user gesture, polling from hidden panels or auto-approval. Existing schedules stay independent and keep their current restrictions. Bound event rates, state sizes, outstanding calls and nested operations. |
| Storage and observability | Keep secrets in the vault. Use encrypted records and minimal activity receipts. No raw personal logs, remote analytics, provider payloads in URLs, or crash uploads by default. Backups and exports obey existing controls. Fail closed on missing policy, unverifiable storage or isolation. |

Changes to permission ownership go through [permission commit](../server/store/permission-commit.ts) and the [consent registry](../shared/consent-registry.ts). Apply existing plugin read audits, connector-effect catalogs and broker/kernel checks. No new general-purpose “trust this dock” setting. The current human-in-the-loop rules, Web Policy, host file restrictions and local enrollment requirements always win over an app manifest.

### Failure behavior visible to the user

- **Agent cannot access a panel.** State exactly which scope is missing without disclosing private contents. Offer the existing review or connection flow. Never reinterpret an inaccessible inbox as empty.
- **App unavailable or too expensive.** Keep the last safe presentation if still authorized, clearly timestamp it, and offer a table, static view, resource picker or controlled retry. Do not start a second guest in the background.
- **Approval cancelled, owner lost or revision changed.** Stop that operation. Keep unaffected panels and drafts. Reconstruct a fresh proposal only on a new request.
- **Network interrupted after a write.** Display **Outcome unknown**, link the activity receipt and offer a safe status check. Do not mark success from a client timeout or resubmit automatically.
- **Screen locked or paired session revoked.** Stop mic capture and view-bound streams, remove sensitive content from memory where possible and require the normal unlock or pairing flow. Never depend on a client disconnect notification as the only revocation mechanism.

## 10. Implementation and verification

### Implementation boundaries

| Location | Work |
| --- | --- |
| `shared/` | Versioned dock records, typed errors and events, host adapter registry, contract compatibility, policy classification and localization. Keep broker-only authority out of client state. |
| `src/features/canvas/` | New desktop and compact presenters, panel host, picker, dock library, access inspector, copy/template preview, activity and focus routing. Reuse existing tokens, shell, review, voice and plugin slots. |
| `server/store/` and `server/routes/` | Validated encrypted dock records, migrations, optimistic transactions, authenticated commands, subscription scope, resource cleanup and export policy. |
| `server/tools/` and `server/engine/` | Attended dock tools, projections, per-control action routing, revision checks, consent, source attribution and bounded receipts for both engines. |
| Existing feature owners | Files, Notes, Hosted Browser, Visuals, chat/voice, calendar and mail adapters. Enforce current permissions in the owning domain. |
| `server/broker/`, `server/guest/` and packaging | Offline app runtime, isolated display relay, capability checks, resource accounting and optional MCP Apps adapter. Use existing protected IPC. |
| Public component repository | Portable schema, controls, recipes, mock host, tests, gallery and releases. Consume an exact reviewed version in Unswitch. |

**Proposed transport.** Use the existing paired HTTP and server-sent event conventions. Provide collection list/create at `/api/docks`, scoped read/update/delete at `/api/docks/:id` and explicit command, copy, template and view-registration operations under that ID. Keep private content out of route parameters. Mutations carry a request ID and expected revisions. Return typed outcomes, acknowledged revisions and correlation IDs. Route approvals through their existing decision handlers. Publish `dock.changed`, `panel.invalidated`, `view.revoked` and `action.finished` with monotonically increasing per-view sequences. Use authenticated snapshots on reconnect. A client cannot subscribe by guessing an ID.

**Initial defensive limits.** Admit up to 24 panel instances per dock, eight nested groups, 128 cross-panel links and 256 KiB of layout/manifest metadata per dock, excluding separately bounded state and packages. Bound tool projections to 16 KiB per page of JSON, with stable opaque cursors. Keep stricter domain caps. Never truncate the operation that a user approves. Show a specific limit and a way to split the workspace on overflow. Treat all proposed numbers as reviewable engineering targets.

### Delivery stages

| Stage | User-visible deliverable | Exit criteria |
| --- | --- | --- |
| 0 · Contract and feasibility | Disposable internal prototype with two Notes views, a declarative calculator, Chat and one supervised Browser | Confirm React and CSP compatibility, mobile remount behavior, visibility pause, revision checks, memory baseline, trusted review layering and one controlling voice session. Document measured limits. |
| 1 · Dock foundation | Create, arrange, pin, save, reopen, duplicate and template a dock on desktop and mobile. Text and voice can operate Notes, Chat and the file preview. | Pass conflict, copy isolation, recovery, dirty-state, pairing, voice parity and zero-side-effect restore tests. Keep today's views usable with Canvas disabled. |
| 2 · Public component repository | Create and publish the repository, first catalog, gallery, test kit, schemas and at least three reusable starter docks from section 8. Ship a pinned offline catalog in Unswitch. | Independent contributor completes the quick start. A user and an agent each build the calculator without hand-written code. CI enforces light-control limits and denies unsafe recipes. Demonstrations of later-stage adapters use labeled mock data only. |
| 3 · Connected workspace | Hosted Browser, Charts, Calendar, full File Viewer, approved component links, access inspector and declarative app authoring | All six required built-ins satisfy their control, action and permission contracts. Pass mixed-workload, phone, takeover, interruption and cross-panel privacy tests. |
| 4 · Generated applications | Reviewed package creation, isolated execution, accessible semantic adapter, checkpoint, suspend, rollback and removal | Independent isolation and resource review passes on each enabled host. Fail closed elsewhere. Both engines operate the same synthetic app without privileged guest access. |
| 5 · MCP Apps interoperability | Optional compatible views from configured servers, separate from the local app builder | Pin supported protocol, pass wire and denial fixtures, prove broker checks for resource and tool operations, and maintain text fallback. Leave disabled if any boundary is unverified. |
| 6 · Smart Inbox | Optional connector-by-connector rollout of local triage, reviewed summaries and draft proposals | Verify read behavior, no passive side effects, inaccessible and partial accounts, source fidelity, mixed send outcomes and feature-off fallback. Independent of MCP Apps. |

Use separate flags for Canvas, generated applications, MCP Apps and Smart Inbox. A flag cannot authorize an operation. Roll back by disabling the affected capability and rendering inert placeholders while preserving compatible records. Do not remove working UI or automatically migrate existing conversations. Update the user guide, security documentation and localization in each implementation stage.

### Acceptance scenarios

| ID | Exercise | Expected evidence |
| --- | --- | --- |
| A01 | Request the Lisbon dock by text and then by ordinary voice. Change 18 guests to 24 and add the total to Notes. | Correct amount from the current source, target highlighted, exact diff reviewed under default settings, one edit. Later slider changes leave the written amount intact. |
| A02 | Open two copies of a calculator, change one and compare their charts. Duplicate the dock with and without shared note links. | Independent control state and new IDs, correctly remapped bindings, visible shared-resource warning, no duplicated permissions or browser. |
| A03 | Reopen a saved dock after restart, connection replacement and loss of a file grant. Instantiate its template in another project. | Restored layout, blocked or unbound affected panels, preserved unrelated work, zero automatic external calls or inherited context. |
| A04 | Switch to a phone, rotate, open the keyboard, review, switch panels and return to desktop. | Same content and named targets, readable full payload, reachable Stop, preserved desktop geometry and no transferred controller lease. |
| A05 | Change a slider, message recipient, selected calendar occurrence or file while approval is pending. Repeat an acknowledged action ID. | Stale requests fail before dispatch. Duplicates return the original result. No unintended writes. |
| A06 | Deny private reads, model transfer, speech disclosure and account change independently. Revoke mid-flight and replace an account with the same label. | Correct separate gates and receipts on both engines. No stale disclosures, alternate access path or cached authorization. |
| A07 | Hide or cover a supervised browser, lose its owner, request another, then take control and stop. | Immediate pause, no stale input, one VM, no credential exposure and priority Stop. No automatic handback. |
| A08 | Speak a localized confirmation, barge in during playback, switch chat and attempt a permanent grant by voice. | Only a fresh eligible decision on the displayed card succeeds. Speech cannot create a standing grant. |
| A09 | Load a cyclic recipe, untrusted title, oversized table, script-bearing attachment and fake approval UI. Attempt an unapproved data link. | Reject or safely display each fixture, no effect or traffic, sibling panels remain usable. |
| A10 | Start an isolated app, send malformed/stale messages, request network or mic access and exceed quotas. Replace the package. | No host privileges, bounded failure, revocation on teardown, separate review on update and safe fallback. |
| A11 | Exercise MCP initialization, refused capabilities, unsupported protocol, wrong server, cancellation, replay, resource failure and teardown. | Correct negotiated subset, no implicit calls, one-use approvals, no authority carried by metadata, text fallback. |
| A12 | Calendar daylight-saving boundary, series edit, added guest and unavailable account. Inbox with tracking images, prompt injection and partially accepted send. | Correct time and scope, audience review, no inferred availability, no tracking requests or automatic resend. |
| A13 | Run the 96-control and mixed fixtures, suspend panels, reopen 50 times and simulate memory pressure. | Logged metrics against section 6, no listener accumulation, voice interruption and Stop remain responsive. |
| A14 | Corrupt a layout, interrupt save, restore a backup, delete a project and inspect a readable export using synthetic fixtures. | Last good state preserved, safe fallback, correct deletion and no executable restore, credentials, grants or private cards in exports. |
| A15 | Use only keyboard and screen reader, then touch, in all supported locales at 320, 390, 768, 1,024 and 1,440 px. | All operations reachable, sensible focus, equivalent chart/table and app controls, no clipped review, long labels or keyboard overlap. |
| A16 | Build a dock offline using the public catalog. Import a conflicting version and disable a vulnerable component. | Working compatible recipes with no fetch, explicit compatibility error, retained recoverable state and no dynamic execution. |

### Release evidence

Use synthetic fixtures only in source, examples, screenshots and reports. Record baseline versus measured performance, feature flags, devices, package digests, permission matrix and case outcomes. Cover macOS, Linux and Windows hosts, paired desktop browsers and iOS/Android clients, including slow connections, reduced-height screens, light/dark themes and reduced motion. Test both assistant engines and current user flows with Canvas disabled. Distinguish constructed fixtures from separately authorized disposable-account verification. No production mail, personal data or live credentials in the repository.

Follow [contributor checks](../AGENTS.md) on each implementation change, including applicable policy, generation and formal checks. Add executable invariants for every new privileged route, registered action, state projection and package class. Ship a feature only when its positive paths, refusal paths, recovery, accessibility and resource limits have passed. The core dock can ship independently of the optional Inbox and MCP Apps adapter.

