# Canvas · MCP Apps

**Deferred draft · Not approved for implementation**

[Canvas](../canvas.md) · Previous: [Generated apps](generated-apps.md) · Next: [Smart Inbox](smart-inbox.md)

[MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) lets an MCP server supply an interactive view with a tool result. This draft shows such a view in an isolated panel. It is optional. Unswitch panels and generated apps don't need it.

## Before this starts

1. [Generated apps](generated-apps.md) has shipped its isolated app VM. This draft reuses it and adds no second way to run outside code.
2. At least two MCP servers that people already use with Unswitch offer views worth having.
3. One version of the extension and its SDK has been chosen and pinned. Unswitch uses `@earendil-works/pi-mcp` as its MCP client, while the official Apps package expects the official MCP packages. Decide between writing a small adapter and adding those packages.

Web hosts usually show these views in a sandboxed frame. Unswitch doesn't load outside HTML in its own page, so the view has to run in the VM. Expect some published apps not to work under these limits.

## Required behavior

| Step | Rule |
| --- | --- |
| Find a view | Accept `_meta.ui.resourceUri` only when it is a `ui://` resource from the same server. Treat it as untrusted text and never as a web address. |
| Fetch it | Add a reviewed, size-limited resource read to the [MCP connector](../../server/connectors/mcp.ts) and [broker](../../server/broker/http-mcp.ts), which only call tools today. Bind it to the server, tool and address. Never fetch it early, follow a redirect to another server or load outside scripts. |
| Start it | Run the view and its sandbox inside the offline VM. Check the sender, protocol version, message format, order and size. Send nothing until both sides finish `ui/initialize`. |
| Share data | Send only the reviewed input and result, with theme, language and size. Never send the conversation, unfiltered results, identity or secrets. Refuse requests for outside domains and device access. |
| Allow actions | Refuse everything that isn't implemented. Allow resizing and lifecycle messages. A tool request becomes a new reviewed request to the same server. |
| Work with the assistant | Require a readable list of controls and values. Without one, show the ordinary text result and explain why. |
| Close it | Remove permissions first, then ask the view to finish. End the VM after a time limit, a dropped connection or a protocol error. Ignore late replies. |

A server calling its own tool “read-only” is not enough to skip a review. Custom MCP servers keep **Block tool calls** or **Ask first**. HTTP servers keep the broker's one-use checks, and local command servers keep their own offline VM.

If any check is missing for a server or host, show the text result and don't start the view.

## Evidence for release

| ID | Exercise | Expected result |
| --- | --- | --- |
| M1 | Use an unsupported version, a refused capability and a resource from a different server. | Text result with a clear reason. |
| M2 | Cancel, replay and delay messages, then drop the connection. | No duplicate calls. The VM closes on time. |
| M3 | Have a view request another server's tool, an outside domain and the microphone. | All refused. |
| M4 | Approve one tool call from a view, then repeat the request. | The second request needs its own review. |
| M5 | Run the recorded protocol messages against the pinned version. | The supported subset matches the published compatibility table. |

## Open questions

- Do enough useful MCP Apps work without network access to make this worthwhile?
- Would showing better text and tables from MCP results help more people sooner?
