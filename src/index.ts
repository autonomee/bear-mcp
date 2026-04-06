import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { execSync } from "child_process";
import { existsSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { createServer, type IncomingMessage, type ServerResponse } from "http";

// --- Bear database location ---
const BEAR_DB_PATH = join(
  homedir(),
  "Library/Group Containers/9K33E3U3T4.net.shinyfrog.bear/Application Data/database.sqlite"
);

if (!existsSync(BEAR_DB_PATH)) {
  console.error("Bear database not found. Is Bear installed?");
  process.exit(1);
}

// --- API key auth (HTTP mode only) ---
const API_KEY = process.env.BEAR_MCP_API_KEY;
const HTTP_PORT = parseInt(process.env.BEAR_MCP_PORT ?? "3333", 10);
const USE_HTTP = process.argv.includes("--http");

// --- Database helpers ---
function getDb(): Database {
  return new Database(BEAR_DB_PATH, { readonly: true });
}

interface NoteRow {
  Z_PK: number;
  ZTITLE: string;
  ZSUBTITLE: string | null;
  ZTEXT: string | null;
  ZCREATIONDATE: number | null;
  ZMODIFICATIONDATE: number | null;
  ZUNIQUEIDENTIFIER: string;
  ZPINNED: number;
  ZARCHIVED: number;
  ZHASFILES: number;
  ZHASIMAGES: number;
  ZTODOCOMPLETED: number;
  ZTODOINCOMPLETED: number;
}

interface TagRow {
  ZTITLE: string;
}

// Core Foundation timestamp epoch: 2001-01-01T00:00:00Z
const CF_EPOCH = 978307200;

function cfTimestampToISO(ts: number | null): string | null {
  if (ts === null || ts === undefined) return null;
  return new Date((ts + CF_EPOCH) * 1000).toISOString();
}

function getTagsForNote(db: Database, notePk: number): string[] {
  const rows = db
    .prepare(
      `SELECT t.ZTITLE FROM ZSFNOTETAG t
       JOIN Z_5TAGS zt ON zt.Z_13TAGS = t.Z_PK
       WHERE zt.Z_5NOTES = ?`
    )
    .all(notePk) as TagRow[];
  return rows.map((r) => r.ZTITLE);
}

function formatNote(
  note: NoteRow,
  tags: string[],
  includeBody: boolean
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    id: note.ZUNIQUEIDENTIFIER,
    title: note.ZTITLE,
    tags,
    pinned: note.ZPINNED === 1,
    created: cfTimestampToISO(note.ZCREATIONDATE),
    modified: cfTimestampToISO(note.ZMODIFICATIONDATE),
    has_images: note.ZHASIMAGES === 1,
    has_files: note.ZHASFILES === 1,
    todos: {
      completed: note.ZTODOCOMPLETED,
      incomplete: note.ZTODOINCOMPLETED,
    },
  };
  if (includeBody) {
    result.body = note.ZTEXT ?? "";
  } else if (note.ZSUBTITLE) {
    result.subtitle = note.ZSUBTITLE;
  }
  return result;
}

// --- MCP Server ---
const server = new McpServer({
  name: "bear-notes",
  version: "1.0.0",
});

// Tool 1: search_notes
server.tool(
  "search_notes",
  "Full-text search across all Bear notes. Returns titles, snippets, and tags.",
  {
    query: z.string().describe("Search term to find in note titles and body text"),
    limit: z
      .number()
      .optional()
      .default(20)
      .describe("Max results to return (default 20)"),
  },
  async ({ query, limit }) => {
    const db = getDb();
    try {
      const notes = db
        .prepare(
          `SELECT Z_PK, ZTITLE, ZSUBTITLE, ZCREATIONDATE, ZMODIFICATIONDATE,
                  ZUNIQUEIDENTIFIER, ZPINNED, ZARCHIVED, ZHASFILES, ZHASIMAGES,
                  ZTODOCOMPLETED, ZTODOINCOMPLETED
           FROM ZSFNOTE
           WHERE ZTRASHED = 0 AND ZPERMANENTLYDELETED = 0
             AND (ZTITLE LIKE '%' || ? || '%' OR ZTEXT LIKE '%' || ? || '%')
           ORDER BY ZMODIFICATIONDATE DESC
           LIMIT ?`
        )
        .all(query, query, limit) as NoteRow[];

      const results = notes.map((note) => {
        const tags = getTagsForNote(db, note.Z_PK);
        return formatNote(note, tags, false);
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ count: results.length, notes: results }, null, 2),
          },
        ],
      };
    } finally {
      db.close();
    }
  }
);

// Tool 2: read_note
server.tool(
  "read_note",
  "Read the full content of a Bear note by title or unique ID.",
  {
    title: z
      .string()
      .optional()
      .describe("Note title (exact or partial match)"),
    id: z
      .string()
      .optional()
      .describe("Bear unique identifier (UUID) for the note"),
  },
  async ({ title, id }) => {
    if (!title && !id) {
      return {
        content: [{ type: "text" as const, text: "Provide either title or id." }],
        isError: true,
      };
    }

    const db = getDb();
    try {
      let note: NoteRow | undefined;

      if (id) {
        note = db
          .prepare(
            `SELECT Z_PK, ZTITLE, ZSUBTITLE, ZTEXT, ZCREATIONDATE, ZMODIFICATIONDATE,
                    ZUNIQUEIDENTIFIER, ZPINNED, ZARCHIVED, ZHASFILES, ZHASIMAGES,
                    ZTODOCOMPLETED, ZTODOINCOMPLETED
             FROM ZSFNOTE WHERE ZUNIQUEIDENTIFIER = ? AND ZTRASHED = 0 AND ZPERMANENTLYDELETED = 0`
          )
          .get(id) as NoteRow | undefined;
      } else if (title) {
        // Try exact match first, then partial
        note = db
          .prepare(
            `SELECT Z_PK, ZTITLE, ZSUBTITLE, ZTEXT, ZCREATIONDATE, ZMODIFICATIONDATE,
                    ZUNIQUEIDENTIFIER, ZPINNED, ZARCHIVED, ZHASFILES, ZHASIMAGES,
                    ZTODOCOMPLETED, ZTODOINCOMPLETED
             FROM ZSFNOTE WHERE ZTITLE = ? AND ZTRASHED = 0 AND ZPERMANENTLYDELETED = 0`
          )
          .get(title) as NoteRow | undefined;

        if (!note) {
          note = db
            .prepare(
              `SELECT Z_PK, ZTITLE, ZSUBTITLE, ZTEXT, ZCREATIONDATE, ZMODIFICATIONDATE,
                      ZUNIQUEIDENTIFIER, ZPINNED, ZARCHIVED, ZHASFILES, ZHASIMAGES,
                      ZTODOCOMPLETED, ZTODOINCOMPLETED
               FROM ZSFNOTE WHERE ZTITLE LIKE '%' || ? || '%' AND ZTRASHED = 0 AND ZPERMANENTLYDELETED = 0
               ORDER BY ZMODIFICATIONDATE DESC LIMIT 1`
            )
            .get(title) as NoteRow | undefined;
        }
      }

      if (!note) {
        return {
          content: [{ type: "text" as const, text: "Note not found." }],
          isError: true,
        };
      }

      const tags = getTagsForNote(db, note.Z_PK);
      const result = formatNote(note, tags, true);

      return {
        content: [
          { type: "text" as const, text: JSON.stringify(result, null, 2) },
        ],
      };
    } finally {
      db.close();
    }
  }
);

// Tool 3: create_note
server.tool(
  "create_note",
  "Create a new Bear note using the bear:// URL scheme. Opens Bear briefly.",
  {
    title: z.string().describe("Note title"),
    body: z.string().optional().default("").describe("Note body in markdown"),
    tags: z
      .array(z.string())
      .optional()
      .default([])
      .describe("Tags to apply (without # prefix)"),
  },
  async ({ title, body, tags }) => {
    const params = new URLSearchParams();
    params.set("title", title);
    if (body) params.set("text", body);
    if (tags.length > 0) params.set("tags", tags.join(","));
    params.set("open_note", "no"); // don't steal focus

    const url = `bear://x-callback-url/create?${params.toString()}`;

    try {
      execSync(`open "${url}"`);
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                status: "created",
                title,
                tags,
                note: "Note created via Bear URL scheme.",
              },
              null,
              2
            ),
          },
        ],
      };
    } catch (err) {
      return {
        content: [
          {
            type: "text" as const,
            text: `Failed to create note: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  }
);

// Tool 4: list_by_tag
server.tool(
  "list_by_tag",
  "List all notes with a specific tag. Supports nested tags (e.g., 'projects/tutoria').",
  {
    tag: z.string().describe("Tag name (without # prefix). Supports nested tags like 'projects/sub'"),
    limit: z
      .number()
      .optional()
      .default(50)
      .describe("Max results (default 50)"),
  },
  async ({ tag, limit }) => {
    const db = getDb();
    try {
      // Match exact tag or child tags (e.g., "projects" matches "projects/tutoria")
      const notes = db
        .prepare(
          `SELECT n.Z_PK, n.ZTITLE, n.ZSUBTITLE, n.ZCREATIONDATE, n.ZMODIFICATIONDATE,
                  n.ZUNIQUEIDENTIFIER, n.ZPINNED, n.ZARCHIVED, n.ZHASFILES, n.ZHASIMAGES,
                  n.ZTODOCOMPLETED, n.ZTODOINCOMPLETED
           FROM ZSFNOTE n
           JOIN Z_5TAGS zt ON zt.Z_5NOTES = n.Z_PK
           JOIN ZSFNOTETAG t ON zt.Z_13TAGS = t.Z_PK
           WHERE n.ZTRASHED = 0 AND n.ZPERMANENTLYDELETED = 0
             AND (t.ZTITLE = ? OR t.ZTITLE LIKE ? || '/%')
           ORDER BY n.ZMODIFICATIONDATE DESC
           LIMIT ?`
        )
        .all(tag, tag, limit) as NoteRow[];

      const results = notes.map((note) => {
        const tags = getTagsForNote(db, note.Z_PK);
        return formatNote(note, tags, false);
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              { tag, count: results.length, notes: results },
              null,
              2
            ),
          },
        ],
      };
    } finally {
      db.close();
    }
  }
);

// Tool 5: list_tags
server.tool(
  "list_tags",
  "List all tags in Bear with note counts. Useful for discovering what's in the notebook.",
  {
    prefix: z
      .string()
      .optional()
      .describe("Filter tags starting with this prefix (e.g., 'projects')"),
  },
  async ({ prefix }) => {
    const db = getDb();
    try {
      let query = `
        SELECT t.ZTITLE as tag, COUNT(zt.Z_5NOTES) as count
        FROM ZSFNOTETAG t
        JOIN Z_5TAGS zt ON zt.Z_13TAGS = t.Z_PK
        JOIN ZSFNOTE n ON zt.Z_5NOTES = n.Z_PK
        WHERE n.ZTRASHED = 0 AND n.ZPERMANENTLYDELETED = 0
      `;
      const params: string[] = [];

      if (prefix) {
        query += ` AND (t.ZTITLE = ? OR t.ZTITLE LIKE ? || '/%')`;
        params.push(prefix, prefix);
      }

      query += ` GROUP BY t.ZTITLE ORDER BY count DESC`;

      const rows = db.prepare(query).all(...params) as {
        tag: string;
        count: number;
      }[];

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ total_tags: rows.length, tags: rows }, null, 2),
          },
        ],
      };
    } finally {
      db.close();
    }
  }
);

// --- Start server ---
async function main() {
  if (USE_HTTP) {
    // HTTP mode with API key auth
    const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      // Auth check
      if (API_KEY) {
        const authHeader = req.headers.authorization;
        if (!authHeader || authHeader !== `Bearer ${API_KEY}`) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized. Provide Bearer token." }));
          return;
        }
      }

      // Only accept POST to /mcp
      if (req.method === "POST" && req.url === "/mcp") {
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await server.connect(transport);
        await transport.handleRequest(req, res);
      } else if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", server: "bear-notes-mcp" }));
      } else {
        res.writeHead(404);
        res.end("Not found");
      }
    });

    httpServer.listen(HTTP_PORT, () => {
      console.error(`Bear Notes MCP server running on http://localhost:${HTTP_PORT}/mcp`);
      if (API_KEY) {
        console.error("API key auth enabled — send Bearer token in Authorization header");
      } else {
        console.error("No BEAR_MCP_API_KEY set — server is open (fine for local use)");
      }
    });
  } else {
    // Stdio mode (default) — used by Claude Code
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("Bear Notes MCP server running on stdio");
  }
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
