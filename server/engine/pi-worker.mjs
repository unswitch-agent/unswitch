// Entry point in the per-turn sandbox. No credential store, HTTP client or tool
// implementations are imported here. The parent owns the model and tool dispatch.
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { attachJsonLineReader, encodeJsonLine } from "../workers/framing.mjs";

process.stdin.on("error", () => process.exit(1));
process.stdin.on("end", () => process.exit(0));
let agent;
let waiting;
function send(frame) {
  process.stdout.write(encodeJsonLine(frame));
}
function request(frame) {
  if (waiting) throw new Error("An agent operation is already pending.");
  return new Promise((resolve, reject) => {
    waiting = { resolve, reject };
    send(frame);
  });
}

function tools(definitions) {
  return definitions.map(spec => ({
    ...spec,
    async execute(id) {
      const response = await request({ op: "tool", id });
      if (response.tools) agent.state.tools = tools(response.tools);
      if (response.isError) throw new Error(response.content[0].text);
      return { content: response.content, details: {} };
    },
  }));
}

async function run(config) {
  agent = new Agent({
    initialState: { tools: tools(config.tools), messages: config.messages, systemPrompt: config.systemPrompt, model: config.model, thinkingLevel: config.thinkingLevel },
    toolExecution: "sequential",
    // Pi snapshots executable tools at loop start. Carry refreshed definitions
    // into its next validation pass after discovery or an account connection.
    prepareNextTurnWithContext: ({ context }) => ({ context: { ...context, tools: agent.state.tools } }),
    streamFn: async () => {
      const message = await request({ op: "generate" });
      const stream = createAssistantMessageEventStream();
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        stream.push({ type: "error", reason: message.stopReason, error: message });
      } else {
        stream.push({ type: "start", partial: { ...message, content: [] } });
        stream.push({ type: "done", reason: message.stopReason, message });
      }
      return stream;
    },
  });
  agent.subscribe(event => {
    if (event.type === "message_start" && event.message.role === "user") send({ op: "user" });
    if (event.type === "message_end" && event.message.role === "toolResult") send({ op: "toolEnd", id: event.message.toolCallId });
  });
  if (config.mode.type === "prompt") await agent.prompt(config.mode.content);
  else await agent.continue();
  send({ op: "done" });
}

attachJsonLineReader(process.stdin, line => {
  try {
    const frame = JSON.parse(line);
    if (frame.op === "start" && !agent) {
      void run(frame).catch(() => send({ op: "failed" }));
    } else if (frame.op === "steer" && agent) {
      agent.steer({ role: "user", content: frame.content, timestamp: Date.now() });
    } else if (frame.op === "reply" && waiting) {
      const { resolve } = waiting;
      waiting = undefined;
      resolve(frame.value);
    } else {
      process.exit(1);
    }
  } catch {
    process.exit(1);
  }
}, { onOverflow: () => process.exit(1) });
