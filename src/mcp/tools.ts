// ============================================================================
// tokenburn MCP araçlarının mantığı (MCP'den bağımsız, saf TypeScript)
//
// server.ts sadece araçları kaydeder ve Claude ile konuşur. Asıl iş burada:
// tarih aralığını çözmek, kayıtları süzmek, gruplamak ve JSON'a dönüştürmek.
// Bu ayrım sayesinde araçları Claude'u çalıştırmadan vitest ile test edebiliyoruz.
// ============================================================================

import { aggregate, bucketKey, type GroupBy, type Row, totalOf } from "../core/aggregate.js";
import { filterByDate, filterByModel, parseDate, parseLast } from "../core/filter.js";
import type { UsageRecord } from "../providers/types.js";

// Hazır dönemler. Claude "bu ay" dediğinde artık "son 7 gün" gibi bir tahmin
// yapmak zorunda kalmıyor; doğrudan this_month gönderebiliyor.
export const periods = ["today", "last_7_days", "this_month", "last_month"] as const;
export type Period = (typeof periods)[number];

/** Kayıt kaynağı: sağlayıcı adlarını alır, kayıt akışı döndürür. Testlerde sahte kaynak verilir. */
export type RecordSource = (providers?: string[]) => AsyncIterable<UsageRecord>;

export interface RangeQuery {
  period?: Period;
  last?: string;
  since?: string;
  until?: string;
}

export interface FilterQuery extends RangeQuery {
  provider?: string;
  model?: string;
}

export interface DateRange {
  since?: Date;
  until?: Date;
}

const startOfDay = (y: number, m: number, d: number) => new Date(y, m, d);
const endOfDay = (y: number, m: number, d: number) => new Date(y, m, d, 23, 59, 59, 999);

/**
 * Sorgudaki tarih alanlarını tek bir aralığa çevirir (yerel saat, iki uç dahil).
 * period, last ve since/until birbirinin alternatifi; birden fazlası verilirse hata.
 */
export function resolveRange(q: RangeQuery, now = new Date()): DateRange {
  const used = [q.period, q.last, q.since ?? q.until].filter((v) => v !== undefined);
  if (used.length > 1) {
    throw new Error("Use only one of period, last, or since/until.");
  }

  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();

  switch (q.period) {
    case "today":
      return { since: startOfDay(y, m, d), until: endOfDay(y, m, d) };
    case "last_7_days":
      return { since: startOfDay(y, m, d - 6), until: endOfDay(y, m, d) };
    case "this_month":
      return { since: startOfDay(y, m, 1), until: endOfDay(y, m, d) };
    case "last_month":
      // Ayın 0. günü = önceki ayın son günü. JavaScript tarihleri bunu kendisi taşır.
      return { since: startOfDay(y, m - 1, 1), until: endOfDay(y, m, 0) };
  }

  if (q.last) return { since: parseLast(q.last, now) };

  const since = q.since ? parseDate(q.since) : undefined;
  const until = q.until ? parseDate(q.until, true) : undefined;
  if (since && until && since > until) throw new Error("since must not be after until.");
  return { since, until };
}

const splitList = (s?: string) =>
  s
    ?.split(",")
    .map((x) => x.trim())
    .filter(Boolean);

/** Kaynaktan kayıtları okur, tarih ve model filtrelerini uygular. */
export function selectRecords(
  source: RecordSource,
  q: FilterQuery,
  now = new Date(),
): { records: AsyncIterable<UsageRecord>; range: DateRange } {
  const range = resolveRange(q, now);
  const dated = filterByDate(source(splitList(q.provider)), range);
  const models = splitList(q.model);
  const records = models && models.length > 0 ? filterByModel(dated, models) : dated;
  return { records, range };
}

// USD'yi 4 haneye yuvarlıyoruz; Claude'a 0.123456789 gibi gürültü göndermeye gerek yok.
const usd = (n: number) => Math.round(n * 10_000) / 10_000;

/** Aralığı Claude'un okuyacağı biçime çevirir: yerel gün (YYYY-MM-DD), yoksa null. */
export function describeRange(range: DateRange) {
  return {
    since: range.since ? bucketKey(range.since, "day") : null,
    until: range.until ? bucketKey(range.until, "day") : null,
  };
}

function rowJson(r: Row, alias?: Map<string, string>, by?: GroupBy) {
  const rename = (p: string) => alias?.get(p) ?? p;
  return {
    key: by === "project" ? rename(r.key) : r.key,
    costUSD: usd(r.costUSD),
    cacheSavedUSD: usd(r.cacheSavedUSD),
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cacheReadTokens: r.cacheReadTokens,
    cacheWriteTokens: r.cacheWriteTokens,
    providers: r.providers,
    projects: r.projects.map(rename),
    models: r.models,
    // Fiyatı bilinmeyen modeller maliyete dahil değil; Claude bunu kullanıcıya söyleyebilsin.
    unpricedModels: r.unpricedModels,
  };
}

/** Girdi token'larının ne kadarı önbellekten geldi (0-100, tek ondalık). */
function cacheHitPercent(r: Row): number {
  const all = r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens;
  return all === 0 ? 0 : Math.round((r.cacheReadTokens / all) * 1000) / 10;
}

export interface SpendQuery extends FilterQuery {
  by: GroupBy;
  top?: number;
  /** Replace project paths with "Project 1..N", ranked by cost, so the output is safe to share. */
  anonymize?: boolean;
}

export async function spendSummary(source: RecordSource, q: SpendQuery, now = new Date()) {
  const { records, range } = selectRecords(source, q, now);
  const rows = await aggregate(records, q.by);
  const total = totalOf(rows);
  const shown = q.top ? rows.slice(0, q.top) : rows;

  // Same idea as `tokenburn report --anonymize`: the biggest spender is Project 1. The ranking
  // always covers every project in range (not just the rows shown), so names stay stable.
  let alias: Map<string, string> | undefined;
  if (q.anonymize) {
    const ranked = await aggregate(selectRecords(source, q, now).records, "project");
    alias = new Map(ranked.map((r, i) => [r.key, `Project ${i + 1}`]));
  }

  return {
    by: q.by,
    range: describeRange(range),
    total: {
      ...rowJson(total, alias, q.by),
      cacheHitPercent: cacheHitPercent(total),
    },
    // top kullanıldıysa toplam yine her şeyi kapsar; kaç satırın gizlendiğini de söylüyoruz.
    rowCount: rows.length,
    rows: shown.map((r) => rowJson(r, alias, q.by)),
    anonymized: q.anonymize === true,
    note: "Costs are API list-price equivalents, not what a subscription plan bills.",
  };
}

// ----------------------------------------------------------------------------
// check_budget: "Bu ay $20 sınırımı aştım mı?" sorusunun cevabı.
// ----------------------------------------------------------------------------

export interface BudgetQuery extends FilterQuery {
  limitUSD: number;
}

const msPerDay = 86_400_000;
/** İki tarih arasındaki takvim günü sayısı (iki uç dahil). Yaz saati kaymalarına karşı yuvarlıyoruz. */
const daysBetween = (a: Date, b: Date) =>
  Math.round(
    (new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime() -
      new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime()) /
      msPerDay,
  ) + 1;

export async function checkBudget(source: RecordSource, q: BudgetQuery, now = new Date()) {
  if (!Number.isFinite(q.limitUSD) || q.limitUSD <= 0) {
    throw new Error("limitUSD must be a positive number.");
  }
  // Tarih verilmediyse bütçeler genelde aylıktır: varsayılan bu ay.
  const hasRange = q.period ?? q.last ?? q.since ?? q.until;
  const query: BudgetQuery = hasRange ? q : { ...q, period: "this_month" };

  const { records, range } = selectRecords(source, query, now);
  const byModel = await aggregate(records, "model");
  const total = totalOf(byModel);
  const spent = total.costUSD;

  // Tahmin sadece "bu ay" için anlamlı: ayın geçen günlerindeki ortalama hızla ay sonu.
  let projection: { dailyAverageUSD: number; projectedUSD: number; daysLeft: number } | null = null;
  if (query.period === "this_month" && range.since) {
    const elapsed = daysBetween(range.since, now);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const daysInMonth = monthEnd.getDate();
    const daily = spent / elapsed;
    projection = {
      dailyAverageUSD: usd(daily),
      projectedUSD: usd(daily * daysInMonth),
      daysLeft: daysInMonth - elapsed,
    };
  }

  return {
    range: describeRange(range),
    limitUSD: q.limitUSD,
    spentUSD: usd(spent),
    remainingUSD: usd(q.limitUSD - spent),
    percentUsed: Math.round((spent / q.limitUSD) * 1000) / 10,
    overBudget: spent > q.limitUSD,
    projection,
    projectedOverBudget: projection ? projection.projectedUSD > q.limitUSD : null,
    // En çok harcayan 3 model: "neyi azaltmalıyım?" sorusuna doğrudan ipucu.
    topModels: byModel.slice(0, 3).map((r) => ({ model: r.key, costUSD: usd(r.costUSD) })),
    unpricedModels: total.unpricedModels,
    note: "Costs are API list-price equivalents, not what a subscription plan bills.",
  };
}

// ----------------------------------------------------------------------------
// compare_periods: "Bu ay geçen aya göre nasıl?" sorusunun cevabı.
//
// Sorun: bu ay henüz yarım, geçen ay ise tam. İkisini düz karşılaştırmak yanıltır.
// Bu yüzden bu_ay vs geçen_ay karşılaştırmasında bir de "aynı günlere kadar" (like-for-like)
// rakamı veriyoruz: geçen ayın sadece ilk N günü, N = bugünün ay içindeki günü.
// ----------------------------------------------------------------------------

export interface CompareQuery {
  current?: Period;
  previous?: Period;
  provider?: string;
  model?: string;
}

async function totalFor(source: RecordSource, q: FilterQuery, now: Date) {
  const { records, range } = selectRecords(source, q, now);
  const rows = await aggregate(records, "model");
  return { total: totalOf(rows), range, rows };
}

const percentChange = (from: number, to: number): number | null =>
  from === 0 ? null : Math.round(((to - from) / from) * 1000) / 10;

export async function comparePeriods(source: RecordSource, q: CompareQuery, now = new Date()) {
  const currentPeriod = q.current ?? "this_month";
  const previousPeriod = q.previous ?? "last_month";
  if (currentPeriod === previousPeriod) throw new Error("current and previous must differ.");

  const filters = { provider: q.provider, model: q.model };
  const cur = await totalFor(source, { ...filters, period: currentPeriod }, now);
  const prev = await totalFor(source, { ...filters, period: previousPeriod }, now);

  // Aynı günlere kadar karşılaştırma yalnızca takvim ayı çifti için anlamlı.
  let likeForLike: {
    previousUSD: number;
    changeUSD: number;
    changePercent: number | null;
    throughDay: number;
  } | null = null;
  if (currentPeriod === "this_month" && previousPeriod === "last_month" && prev.range.since) {
    const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0);
    const throughDay = Math.min(now.getDate(), lastMonthEnd.getDate());
    const until = new Date(prev.range.since.getFullYear(), prev.range.since.getMonth(), throughDay);
    const same = await totalFor(
      source,
      { ...filters, since: bucketKey(prev.range.since, "day"), until: bucketKey(until, "day") },
      now,
    );
    likeForLike = {
      previousUSD: usd(same.total.costUSD),
      changeUSD: usd(cur.total.costUSD - same.total.costUSD),
      changePercent: percentChange(same.total.costUSD, cur.total.costUSD),
      throughDay,
    };
  }

  const side = (t: Awaited<ReturnType<typeof totalFor>>, period: Period) => ({
    period,
    range: describeRange(t.range),
    costUSD: usd(t.total.costUSD),
    inputTokens: t.total.inputTokens,
    outputTokens: t.total.outputTokens,
    cacheSavedUSD: usd(t.total.cacheSavedUSD),
  });

  // Hangi modelin payı ne kadar değişti? Fark mutlak değere göre sıralı, en büyük 5.
  const prevByModel = new Map(prev.rows.map((r) => [r.key, r.costUSD]));
  const curByModel = new Map(cur.rows.map((r) => [r.key, r.costUSD]));
  const models = [...new Set([...prevByModel.keys(), ...curByModel.keys()])]
    .map((m) => {
      const c = curByModel.get(m) ?? 0;
      const p = prevByModel.get(m) ?? 0;
      return { model: m, currentUSD: usd(c), previousUSD: usd(p), changeUSD: usd(c - p) };
    })
    .sort((a, b) => Math.abs(b.changeUSD) - Math.abs(a.changeUSD))
    .slice(0, 5);

  return {
    current: side(cur, currentPeriod),
    previous: side(prev, previousPeriod),
    changeUSD: usd(cur.total.costUSD - prev.total.costUSD),
    changePercent: percentChange(prev.total.costUSD, cur.total.costUSD),
    likeForLike,
    biggestModelChanges: models,
    unpricedModels: [...new Set([...cur.total.unpricedModels, ...prev.total.unpricedModels])],
    note:
      likeForLike === null
        ? "Periods may differ in length; compare with care. Costs are API list-price equivalents."
        : "The running month is partial; likeForLike compares the same days. Costs are API list-price equivalents.",
  };
}
