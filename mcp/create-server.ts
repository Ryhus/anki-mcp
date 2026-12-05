import { McpServer } from "@modelcontextprotocol/server";
import { registerCardTools } from "./tools/cards/index.js";
import { registerCollectionTools } from "./tools/collection/register.js";
import { registerDeckTools } from "./tools/decks/index.js";
import { registerMediaTools } from "./tools/media/index.js";
import { registerNoteTypeTools } from "./tools/note-types/index.js";
import { registerNoteTools } from "./tools/notes/index.js";
import { registerPackageTools } from "./tools/packages/register.js";
import { registerReviewerTools } from "./tools/reviewer/register.js";
import { registerStatisticsTools } from "./tools/statistics/register.js";

/** Builds an independent server without starting a transport or calling Anki. */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "anki-mcp-server",
    version: "0.1.2",
  });

  registerDeckTools(server);
  registerCardTools(server);
  registerReviewerTools(server);
  registerNoteTypeTools(server);
  registerNoteTools(server);
  registerMediaTools(server);
  registerStatisticsTools(server);
  registerPackageTools(server);
  registerCollectionTools(server);

  return server;
}
