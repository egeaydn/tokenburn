import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { aggregate, totalOf } from "../src/core/aggregate.js";
import type { UsageRecord } from "../src/providers/types.js";

const rec = (over: Partial<UsageRecord>): UsageRecord => ({
  timestamp: new Date(2026, 11, 10, 12),
  provider: "claude-code",
  model: "claude-sonnet-5-5", // $2 per 1M input tokens
  project: "C:\\work\\app",
  sessionId: "aaaaaaaa-1111",
  inputTokens: 1_000_000,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  ...over,
});

describe("group by session", () => {
  const records = [
    rec({}),
    rec({}), // same session again: $4 in total
    rec({ sessionId: "bbbbbbbb-2222", project: "c:\\work\\app" }), // same folder, other drive-letter case
    rec({
      sessionId: "cccccccc-3333",
      project: "/work/api",
      provider: "codex",
      inputTokens: 3_000_000,
    }),
  ];

  it("keys rows by session id, biggest spender first", async () => {
    const rows = await aggregate(records, "session");
    expect(rows.map((r) => [r.key, r.costUSD])).toEqual([
      ["cccccccc-3333", 6],
      ["aaaaaaaa-1111", 4],
      ["bbbbbbbb-2222", 2],
    ]);
  });

  it("records the normalized project of each session", async () => {
    const rows = await aggregate(records, "session");
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(byKey["aaaaaaaa-1111"]?.projects).toEqual(["C:/work/app"]);
    // Windows path case and separators are normalized exactly as for --project.
    expect(byKey["bbbbbbbb-2222"]?.projects).toEqual(["C:/work/app"]);
    expect(byKey["cccccccc-3333"]?.projects).toEqual(["/work/api"]);
    expect(byKey["cccccccc-3333"]?.providers).toEqual(["codex"]);
  });

  it("keeps the total free of project names", async () => {
    const total = totalOf(await aggregate(records, "session"));
    expect(total.costUSD).toBe(12);
    expect(total.projects).toEqual([]);
  });
});

describe("session command", () => {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const fixtureDir = fileURLToPath(new URL("./fixtures/claude", import.meta.url));
  const run = (args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", cli, ...args, "--provider", "claude-code"], {
      encoding: "utf8",
      timeout: 15_000,
      env: { ...process.env, CLAUDE_CONFIG_DIR: fixtureDir, TZ: "UTC" },
    });

  it("prints a table labelled with project and short session id", () => {
    const out = run(["session"]);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("Session");
    expect(out.stdout).toContain("demo-repo s1");
  });

  it("supports --json", () => {
    const out = run(["session", "--json"]);
    const body = JSON.parse(out.stdout);
    expect(body.rows.some((r: { key: string }) => r.key === "s1")).toBe(true);
    expect(body.rows[0].projects.length).toBeGreaterThan(0);
  });
});
