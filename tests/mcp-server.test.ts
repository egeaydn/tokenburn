import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

// Starts the real server over stdio (via tsx, so no build is needed) and talks MCP to it,
// pointed at the test fixtures instead of the machine's own logs.
const root = fileURLToPath(new URL("..", import.meta.url));
const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));

let client: Client;

beforeAll(async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/mcp/server.ts"],
    cwd: root,
    env: {
      ...(process.env as Record<string, string>),
      CLAUDE_CONFIG_DIR: `${fixtures}/claude`,
      CODEX_HOME: `${fixtures}/codex`,
    },
    stderr: "ignore",
  });
  client = new Client({ name: "tokenburn-test", version: "0" });
  await client.connect(transport);
}, 30_000);

afterAll(async () => {
  await client?.close();
});

const textOf = (res: Awaited<ReturnType<Client["callTool"]>>) =>
  (res.content as { type: string; text: string }[])[0]?.text ?? "";

describe("MCP server over stdio", () => {
  it("reports the package version in the handshake", () => {
    expect(client.getServerVersion()).toMatchObject({ name: "tokenburn", version: pkg.version });
  });

  it("lists its tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "check_budget",
      "compare_periods",
      "get_spend_summary",
      "list_providers",
    ]);
  });

  it("summarises fixture usage by provider", async () => {
    const res = await client.callTool({ name: "get_spend_summary", arguments: { by: "month" } });
    expect(res.isError).toBeFalsy();
    const body = JSON.parse(textOf(res));
    expect(body.rows.length).toBeGreaterThan(0);
    expect(body.total.providers.sort()).toEqual(["claude-code", "codex"]);
  });

  it("anonymizes project names end to end", async () => {
    const res = await client.callTool({
      name: "get_spend_summary",
      arguments: { by: "project", anonymize: true },
    });
    const body = JSON.parse(textOf(res));
    expect(body.rows.map((r: { key: string }) => r.key)[0]).toBe("Project 1");
    expect(textOf(res)).not.toContain("demo-repo");
  });

  it("returns a tool error, not a crash, for bad input", async () => {
    const res = await client.callTool({
      name: "get_spend_summary",
      arguments: { by: "day", period: "today", last: "7d" },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/only one/);
  });
});
