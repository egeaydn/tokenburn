import { describe, expect, it } from "vitest";
import {
  checkBudget,
  comparePeriods,
  type RecordSource,
  resolveRange,
  spendSummary,
} from "../src/mcp/tools.js";
import type { UsageRecord } from "../src/providers/types.js";

// Fixed "now": Wednesday 11 Dec 2026, 15:00 local time.
const now = new Date(2026, 11, 11, 15);

function rec(day: Date, over: Partial<UsageRecord> = {}): UsageRecord {
  return {
    timestamp: day,
    provider: "claude-code",
    model: "claude-sonnet-5-5",
    project: "/work/app",
    sessionId: "s1",
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    ...over,
  };
}

// claude-sonnet-5-5 input is $2 / 1M tokens, so each default record costs $2.
const records: UsageRecord[] = [
  rec(new Date(2026, 10, 30, 23)), // 30 Nov: last month
  rec(new Date(2026, 11, 1, 0, 30)), // 1 Dec: this month
  rec(new Date(2026, 11, 5, 12), { provider: "codex", model: "gpt-6-luna", project: "/work/api" }),
  rec(new Date(2026, 11, 11, 9), { model: "claude-haiku-5-5" }),
  rec(new Date(2026, 11, 11, 10), { model: "mystery-model-1" }),
];

const source: RecordSource = async function* (providers) {
  for (const r of records) if (!providers || providers.includes(r.provider)) yield r;
};

const day = (d?: Date) =>
  d &&
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

describe("resolveRange", () => {
  it("resolves calendar periods in local time", () => {
    const t = resolveRange({ period: "today" }, now);
    expect([day(t.since), day(t.until)]).toEqual(["2026-12-11", "2026-12-11"]);

    const w = resolveRange({ period: "last_7_days" }, now);
    expect([day(w.since), day(w.until)]).toEqual(["2026-12-05", "2026-12-11"]);

    const m = resolveRange({ period: "this_month" }, now);
    expect([day(m.since), day(m.until)]).toEqual(["2026-12-01", "2026-12-11"]);

    const lm = resolveRange({ period: "last_month" }, now);
    expect([day(lm.since), day(lm.until)]).toEqual(["2026-11-01", "2026-11-30"]);
  });

  it("handles last_month across a year boundary", () => {
    const r = resolveRange({ period: "last_month" }, new Date(2027, 0, 15));
    expect([day(r.since), day(r.until)]).toEqual(["2026-12-01", "2026-12-31"]);
  });

  it("supports since/until and last", () => {
    const r = resolveRange({ since: "2026-12-01", until: "2026-12-05" }, now);
    expect([day(r.since), day(r.until)]).toEqual(["2026-12-01", "2026-12-05"]);
    expect(r.until?.getHours()).toBe(23);
    expect(day(resolveRange({ last: "2w" }, now).since)).toBe("2026-11-28");
  });

  it("returns an open range when nothing is given", () => {
    expect(resolveRange({}, now)).toEqual({ since: undefined, until: undefined });
  });

  it("rejects conflicting or reversed inputs", () => {
    expect(() => resolveRange({ period: "today", last: "7d" }, now)).toThrow(/only one/);
    expect(() => resolveRange({ last: "7d", since: "2026-12-01" }, now)).toThrow(/only one/);
    expect(() => resolveRange({ since: "2026-12-05", until: "2026-12-01" }, now)).toThrow(/after/);
    expect(() => resolveRange({ since: "yesterday" }, now)).toThrow(/Invalid date/);
  });
});

describe("spendSummary", () => {
  it("filters to this month and reports the range as local days", async () => {
    const s = await spendSummary(source, { by: "day", period: "this_month" }, now);
    expect(s.range).toEqual({ since: "2026-12-01", until: "2026-12-11" });
    expect(s.rows.map((r) => r.key)).toEqual(["2026-12-01", "2026-12-05", "2026-12-11"]);
  });

  it("keeps last month's record out of this month", async () => {
    const s = await spendSummary(source, { by: "month", period: "last_month" }, now);
    expect(s.rows.map((r) => r.key)).toEqual(["2026-11"]);
    expect(s.total.costUSD).toBe(2);
  });

  it("filters by model substring, case-insensitive", async () => {
    const s = await spendSummary(source, { by: "model", model: "SONNET,haiku" }, now);
    expect(s.rows.map((r) => r.key).sort()).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);
  });

  it("filters by provider", async () => {
    const s = await spendSummary(source, { by: "project", provider: "codex" }, now);
    expect(s.rows.map((r) => r.key)).toEqual(["/work/api"]);
  });

  it("limits rows with top but keeps the full total", async () => {
    const all = await spendSummary(source, { by: "day" }, now);
    const top = await spendSummary(source, { by: "day", top: 1 }, now);
    expect(top.rows).toHaveLength(1);
    expect(top.rowCount).toBe(all.rows.length);
    expect(top.total.costUSD).toBe(all.total.costUSD);
  });

  it("flags unpriced models instead of guessing a cost", async () => {
    const s = await spendSummary(source, { by: "model", period: "today" }, now);
    expect(s.total.unpricedModels).toEqual(["mystery-model-1"]);
    const mystery = s.rows.find((r) => r.key === "mystery-model-1");
    expect(mystery?.costUSD).toBe(0);
  });

  it("reports cache hit rate and cache savings", async () => {
    const cached: RecordSource = async function* () {
      yield rec(now, { inputTokens: 250_000, cacheReadTokens: 750_000 });
    };
    const s = await spendSummary(cached, { by: "day" }, now);
    expect(s.total.cacheHitPercent).toBe(75);
    // 750k cached tokens at ($2 - $0.10) per 1M saved
    expect(s.total.cacheSavedUSD).toBeCloseTo(1.425, 4);
  });

  it("rounds USD to 4 decimals", async () => {
    const tiny: RecordSource = async function* () {
      yield rec(now, { inputTokens: 1 }); // $0.000002
    };
    const s = await spendSummary(tiny, { by: "day" }, now);
    expect(s.total.costUSD).toBe(0);
  });
});

describe("checkBudget", () => {
  it("defaults to this month and projects the month end", async () => {
    const b = await checkBudget(source, { limitUSD: 10 }, now);
    expect(b.range).toEqual({ since: "2026-12-01", until: "2026-12-11" });
    expect(b.projection?.daysLeft).toBe(20);
    expect(b.projection?.dailyAverageUSD).toBeCloseTo(b.spentUSD / 11, 3);
    expect(b.projection?.projectedUSD).toBeCloseTo((b.spentUSD / 11) * 31, 2);
    expect(b.remainingUSD).toBeCloseTo(10 - b.spentUSD, 4);
    expect(b.topModels.length).toBeLessThanOrEqual(3);
  });

  it("flags overspend", async () => {
    const b = await checkBudget(source, { limitUSD: 1, period: "last_month" }, now);
    expect(b.spentUSD).toBe(2);
    expect(b.overBudget).toBe(true);
    expect(b.percentUsed).toBe(200);
    expect(b.remainingUSD).toBe(-1);
    // Projection only makes sense for the running month.
    expect(b.projection).toBeNull();
    expect(b.projectedOverBudget).toBeNull();
  });

  it("respects other range and model filters", async () => {
    const b = await checkBudget(
      source,
      { limitUSD: 100, since: "2026-11-30", model: "sonnet" },
      now,
    );
    expect(b.range.since).toBe("2026-11-30");
    expect(b.topModels.map((m) => m.model)).toEqual(["claude-sonnet-5-5"]);
    expect(b.spentUSD).toBe(4);
  });

  it("rejects a non-positive limit", async () => {
    await expect(checkBudget(source, { limitUSD: 0 }, now)).rejects.toThrow(/positive/);
  });
});

describe("comparePeriods", () => {
  // claude-sonnet-5-5 input is $2 / 1M tokens; claude-haiku-5-5 is priced too.
  const sonnet = (d: Date, millions = 1) => rec(d, { inputTokens: millions * 1_000_000 });
  const data: UsageRecord[] = [
    sonnet(new Date(2026, 10, 5, 12)), // Nov 5:  $2 (within the first 11 days)
    sonnet(new Date(2026, 10, 20, 12), 2), // Nov 20: $4 (after day 11)
    sonnet(new Date(2026, 11, 3, 12)), // Dec 3:  $2
    sonnet(new Date(2026, 11, 10, 12)), // Dec 10: $2
  ];
  const src: RecordSource = async function* () {
    yield* data;
  };

  it("compares this month with last month and with the same days of last month", async () => {
    const c = await comparePeriods(src, {}, now);
    expect(c.current.costUSD).toBe(4);
    expect(c.previous.costUSD).toBe(6);
    expect(c.changeUSD).toBe(-2);
    expect(c.changePercent).toBe(-33.3);
    // Only Nov 1-11 counts for the fair comparison: $2 -> $4 is +100%.
    expect(c.likeForLike).toEqual({
      previousUSD: 2,
      changeUSD: 2,
      changePercent: 100,
      throughDay: 11,
    });
    expect(c.biggestModelChanges[0]).toMatchObject({ model: "claude-sonnet-5-5", changeUSD: -2 });
  });

  it("caps the like-for-like day at the end of a shorter previous month", async () => {
    const mar31 = new Date(2026, 2, 31, 12); // February has 28 days
    const feb = async function* () {
      yield sonnet(new Date(2026, 1, 27, 12));
      yield sonnet(mar31);
    } satisfies RecordSource;
    const c = await comparePeriods(feb, {}, mar31);
    expect(c.likeForLike?.throughDay).toBe(28);
    expect(c.likeForLike?.previousUSD).toBe(2);
  });

  it("reports a null percent when the previous period is empty", async () => {
    const onlyNow: RecordSource = async function* () {
      yield sonnet(new Date(2026, 11, 10, 12));
    };
    const c = await comparePeriods(onlyNow, {}, now);
    expect(c.previous.costUSD).toBe(0);
    expect(c.changePercent).toBeNull();
    expect(c.likeForLike?.changePercent).toBeNull();
  });

  it("skips like-for-like for other period pairs and rejects identical ones", async () => {
    const c = await comparePeriods(src, { current: "today", previous: "last_7_days" }, now);
    expect(c.likeForLike).toBeNull();
    await expect(comparePeriods(src, { current: "today", previous: "today" }, now)).rejects.toThrow(
      /differ/,
    );
  });
});

describe("anonymize", () => {
  const secret = "/home/alice/secret-client";
  const data: UsageRecord[] = [
    rec(new Date(2026, 11, 10, 9), { project: "/home/alice/small", sessionId: "s-small" }),
    rec(new Date(2026, 11, 10, 10), {
      project: secret,
      sessionId: "s-big",
      inputTokens: 5_000_000,
    }),
    rec(new Date(2026, 11, 10, 11), { project: secret, sessionId: "s-big" }),
  ];
  const src: RecordSource = async function* () {
    yield* data;
  };

  it("ranks projects by cost and hides every real path", async () => {
    const s = await spendSummary(src, { by: "project", anonymize: true }, now);
    expect(s.rows.map((r) => r.key)).toEqual(["Project 1", "Project 2"]);
    expect(s.rows[0]?.costUSD).toBe(12); // the secret client: 6M tokens at $2
    expect(s.anonymized).toBe(true);
    expect(JSON.stringify(s)).not.toContain("alice");
  });

  it("uses the same names when grouping by something else", async () => {
    const s = await spendSummary(src, { by: "session", anonymize: true }, now);
    const big = s.rows.find((r) => r.key === "s-big");
    expect(big?.projects).toEqual(["Project 1"]);
    expect(JSON.stringify(s)).not.toContain("alice");
  });

  it("keeps names stable when top hides rows", async () => {
    const s = await spendSummary(src, { by: "project", anonymize: true, top: 1 }, now);
    expect(s.rows).toHaveLength(1);
    expect(s.rows[0]?.key).toBe("Project 1");
    expect(s.rowCount).toBe(2);
  });

  it("leaves paths alone unless asked", async () => {
    const s = await spendSummary(src, { by: "project" }, now);
    expect(s.rows[0]?.key).toBe(secret);
    expect(s.anonymized).toBe(false);
  });
});
