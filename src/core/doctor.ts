import type { Provider } from "../providers/types.js";
import { bucketKey } from "./aggregate.js";
import { defaultPrices, findPrice, type PriceTable } from "./pricing.js";

export interface ProviderReport {
  name: string;
  location?: string;
  records: number;
  sessions: number;
  /** Local days (YYYY-MM-DD) of the first and last record. */
  first?: string;
  last?: string;
  models: string[];
  unpricedModels: string[];
  /** Set when reading the logs threw; the other providers are still checked. */
  error?: string;
}

/** Reads every provider once and summarises what it found, without ever throwing. */
export async function diagnose(
  providers: Provider[],
  prices: PriceTable = defaultPrices,
): Promise<ProviderReport[]> {
  const reports: ProviderReport[] = [];
  for (const p of providers) {
    const report: ProviderReport = {
      name: p.name,
      location: p.location,
      records: 0,
      sessions: 0,
      models: [],
      unpricedModels: [],
    };
    const sessions = new Set<string>();
    const models = new Set<string>();
    let first: Date | undefined;
    let last: Date | undefined;
    try {
      for await (const r of p.read()) {
        report.records++;
        sessions.add(r.sessionId);
        models.add(r.model);
        if (!first || r.timestamp < first) first = r.timestamp;
        if (!last || r.timestamp > last) last = r.timestamp;
      }
    } catch (err) {
      report.error = err instanceof Error ? err.message : String(err);
    }
    report.sessions = sessions.size;
    report.models = [...models].sort();
    report.unpricedModels = report.models.filter((m) => !findPrice(m, prices));
    if (first) report.first = bucketKey(first, "day");
    if (last) report.last = bucketKey(last, "day");
    reports.push(report);
  }
  return reports;
}

/** Environment variable that moves each provider's log folder, for the "nothing found" hint. */
const envHints: Record<string, string> = {
  "claude-code": "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
};

export interface DoctorMeta {
  version: string;
  node: string;
  platform: string;
}

const num = (n: number) => n.toLocaleString("en-US");

export function renderDoctor(reports: ProviderReport[], meta: DoctorMeta): string {
  const lines = [`tokenburn ${meta.version} · node ${meta.node} · ${meta.platform}`, ""];
  for (const r of reports) {
    lines.push(r.name);
    if (r.location) lines.push(`  looking in:  ${r.location}`);
    if (r.error) {
      lines.push(`  error:       ${r.error}`);
    } else if (r.records === 0) {
      lines.push("  found:       no usage data");
      const env = envHints[r.name];
      if (env) lines.push(`  hint:        if your logs live elsewhere, set ${env}`);
    } else {
      lines.push(`  found:       ${num(r.records)} requests in ${num(r.sessions)} sessions`);
      if (r.first && r.last) lines.push(`  period:      ${r.first} to ${r.last}`);
      lines.push(`  models:      ${r.models.join(", ")}`);
      if (r.unpricedModels.length > 0) {
        lines.push(
          `  no price:    ${r.unpricedModels.join(", ")} (tokens are counted, cost is not; please open an issue)`,
        );
      }
    }
    lines.push("");
  }
  const usable = reports.filter((r) => r.records > 0).length;
  lines.push(
    usable > 0
      ? `${usable} of ${reports.length} tools have usage data.`
      : "No usage data found for any tool.",
  );
  return lines.join("\n");
}
