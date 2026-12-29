/**
 * server.js — lets Claude Code on this PC use TimeTracker's to-dos and ideas.
 *
 * Claude starts this itself and talks to it over stdin/stdout, one JSON message per
 * line (the Model Context Protocol). Nothing but those messages may go to stdout.
 * See README.md for setting it up.
 */
const readline = require('readline');
const { tools, INSTRUCTIONS } = require('./tools');

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const describe = ([name, t]) => ({
  name, description: t.description,
  inputSchema: { type: 'object', properties: t.input, required: t.required || [], additionalProperties: false },
  annotations: { readOnlyHint: !!t.readOnly, destructiveHint: false },
});

function check(tool, args) {
  for (const name of tool.required || []) if (args[name] === undefined) throw new Error(`Missing ${name}.`);
  for (const [name, value] of Object.entries(args)) {
    const rule = Object.hasOwn(tool.input, name) && tool.input[name];
    if (!rule) throw new Error(`There is no "${name}" option.`);
    if (typeof value !== rule.type) throw new Error(`${name} must be a ${rule.type}.`);
    if (rule.enum && !rule.enum.includes(value)) throw new Error(`${name} must be one of: ${rule.enum.join(', ')}.`);
  }
}

async function runTool({ name, arguments: args = {} }) {
  try {
    if (!Object.hasOwn(tools, name)) throw new Error(`There is no tool called ${name}.`);
    check(tools[name], args);
    const result = await tools[name].run(args);
    return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 1) }] };
  } catch (e) {
    return { isError: true, content: [{ type: 'text', text: e.message }] };
  }
}

const methods = {
  initialize: ({ protocolVersion }) => ({
    protocolVersion: VERSIONS.includes(protocolVersion) ? protocolVersion : VERSIONS[0],
    capabilities: { tools: {} },
    serverInfo: { name: 'timetracker', version: '1.0.0' },
    instructions: INSTRUCTIONS,
  }),
  ping: () => ({}),
  'tools/list': () => ({ tools: Object.entries(tools).map(describe) }),
  'tools/call': runTool,
};

const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

readline.createInterface({ input: process.stdin }).on('line', async line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); }
  catch { return send({ id: null, error: { code: -32700, message: 'Not valid JSON' } }); }
  const { id, method, params = {} } = message;
  if (id === undefined || !method) return; // a notification or a reply: nothing to answer
  if (!Object.hasOwn(methods, method)) return send({ id, error: { code: -32601, message: `Unknown method ${method}` } });
  send({ id, result: await methods[method](params) });
});
