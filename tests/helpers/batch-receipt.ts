// Successful hosted execution fixture. Each acknowledgement identifies the exact submitted step.
export function confirmedBatch(args: Record<string, unknown>) {
  const tools = (args.tools ?? []) as { tool_slug: string }[];
  return { text: "OK", structured: { successful: true, data: { results: tools.map(({ tool_slug }, index) =>
    ({ index, tool_slug, response: { successful: true, data: {} } })) } } };
}
