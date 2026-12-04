// SONARA MCP server: lets the Claude app (Claude Desktop, Claude Code) DJ with SONARA over stdio, using the person's
// normal Claude plan, no API key (docs/FREE-AI.md §3). `npm run mcp` / `node server/mcp.js`.
//
// It does not start SONARA: `npm start` must be running with the SONARA page open. stdout is the JSON-RPC channel,
// so nothing here may write to it; diagnostics go to stderr.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DEFAULT_SONARA_URL, createLink, pageUrlFor, resolveSonaraUrl } from './mcp-link.js';
import { GUIDE_URI, callTool, createTools, planningGuide } from './mcp-tools.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** What the Claude app is told about SONARA, naming the page at `origin` (SONARA_URL). */
export function instructionsFor(origin = DEFAULT_SONARA_URL) {
  return `SONARA is an autonomous AI DJ running on this computer. Call get_status first. To DJ, either start a mood (start_set / set_vibe) or design the whole journey yourself and hand it over with plan_journey (read ${GUIDE_URI} for the schema and planning rules). SONARA picks, beat-matches and mixes the tracks. SONARA must be running (npm start) with ${pageUrlFor(origin)} open in a browser; if a result carries a notice (e.g. click the page once to enable audio), tell the user.`;
}

function version() {
  try {
    return JSON.parse(readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Builds the MCP server over a link (server/mcp-link.js). Not connected to a transport yet. */
export function createMcpServer({ link }) {
  const server = new McpServer({ name: 'sonara', title: 'SONARA', version: version() }, { instructions: instructionsFor(link?.origin) });

  for (const tool of createTools(link)) {
    server.registerTool(tool.name, {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }, (args) => callTool(tool, args));
  }

  server.registerResource('journey-planning-guide', GUIDE_URI, {
    title: 'How to plan a SONARA journey',
    description: 'Mood presets, the JourneySpec schema and the planning rules for plan_journey.',
    mimeType: 'text/markdown',
  }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: planningGuide() }] }));

  server.registerPrompt('dj_set', {
    title: 'DJ a set with SONARA',
    description: 'Plan a journey for the vibe you describe and start it in SONARA.',
    argsSchema: { vibe: z.string().optional().describe('The vibe, e.g. "60-minute sunset set from deep house to melodic techno"') },
  }, ({ vibe }) => ({
    messages: [{
      role: 'user',
      content: {
        type: 'text',
        text: [
          `I want SONARA to DJ${vibe ? `: ${vibe}` : ' a set that fits right now'}.`,
          `First call get_status. Then read ${GUIDE_URI} if you have not yet, design the journey yourself and hand it over with plan_journey.`,
          'Afterwards tell me the arc you planned in a few lines.',
        ].join(' '),
      },
    }],
  }));

  return server;
}

const SHUTDOWN_GRACE_MS = 15_000;

/** The MCP server needs Node 22+ (global WebSocket); → an error sentence, or null when this Node works. */
export function nodeProblem(WebSocketImpl = globalThis.WebSocket, nodeVersion = process.versions.node) {
  if (typeof WebSocketImpl === 'function') return null;
  return `SONARA's MCP server needs Node.js 22 or newer, but Claude started it with Node ${nodeVersion}. Install Node 22+ (https://nodejs.org) or put the full path to a Node 22+ node executable in "command" in your Claude config.`;
}

async function main() {
  const problem = nodeProblem();
  if (problem) {
    process.stderr.write(`[sonara-mcp] ${problem}\n`);
    process.exit(1);
  }
  let baseUrl;
  try {
    baseUrl = resolveSonaraUrl(process.env.SONARA_URL);
  } catch (err) {
    process.stderr.write(`[sonara-mcp] ${err.message}\n`);
    process.exit(2);
  }
  const link = createLink({ baseUrl, log: (level, message) => process.stderr.write(`[sonara-mcp] ${message}\n`) });
  const server = createMcpServer({ link });
  await server.connect(new StdioServerTransport());
  // stdin ended (the client half-closed it after its last request): let the answers still being worked on go out,
  // close the link once they are done and let the process exit on its own. The backstop timer is unref'd, so it
  // only fires if something keeps the process alive.
  process.stdin.on('end', () => {
    link.closeWhenIdle();
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
  });
  const shutdown = () => {
    link.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`[sonara-mcp] ${err?.stack || err}\n`);
    process.exit(1);
  });
}
