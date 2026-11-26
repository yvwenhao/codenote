'use strict';

const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { operations, execute, errorResult } = require('./automation.cjs');
const { version } = require('../package.json');

async function runServer(workspace) {
  const server = new McpServer({ name: 'CodeNote', version }, {
    instructions: 'Use CodeNote to read C source and write notes in this workspace. Read the source snapshot before writing. Preserve existing notes and references. Ask the user to choose among ambiguous function candidates. Resolve version conflicts explicitly.'
  });
  for (const [name, operation] of Object.entries(operations)) {
    server.registerTool(name, {
      description: operation.description,
      inputSchema: operation.fields,
      annotations: { readOnlyHint: Boolean(operation.readOnly) }
    }, async (args) => {
      try {
        const result = await execute(workspace, name, args);
        return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        const result = errorResult(error);
        return { isError: true, structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
    });
  }
  await server.connect(new StdioServerTransport());
}

module.exports = { runServer };
