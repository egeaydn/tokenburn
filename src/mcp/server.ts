// ============================================================================
// tokenburn MCP server
//
// Bu dosya sadece "kablolama" yapar: araçları kaydeder, girdileri zod ile tanımlar
// ve sonucu Claude'a metin olarak döndürür. Hesaplama mantığı tools.ts içinde,
// böylece testler Claude olmadan çalışabiliyor.
//
// Araçlar:
//   1. get_spend_summary → gün/ay/proje/modele göre harcama özeti
//   2. check_budget      → bir harcama sınırına göre durum ve ay sonu tahmini
//   3. compare_periods   → iki dönemin karşılaştırması (bu ay vs geçen ay)
//   4. list_providers    → okunabilen AI kodlama araçları
//
// Açıklamalar (description) İngilizce, çünkü paket herkese açık ve Claude
// hangi aracı seçeceğine bu metinlere bakarak karar veriyor.
// ============================================================================

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import pkg from "../../package.json" with { type: "json" };
import { providerNames, selectProviders } from "../providers/index.js";
import type { UsageRecord } from "../providers/types.js";
import { checkBudget, comparePeriods, periods, spendSummary } from "./tools.js";

const server = new McpServer({
  name: "tokenburn",
  // Sürümü elle yazmak yerine package.json'dan okuyoruz; artık hiç kaymaz.
  version: pkg.version,
});

// Gerçek kayıt kaynağı: seçilen sağlayıcıların loglarını sırayla akıtır.
async function* realSource(names?: string[]): AsyncGenerator<UsageRecord> {
  for (const p of selectProviders(names)) yield* p.read();
}

// Her araç aynı şekilde yanıt döndürür: JSON metni. Hata olursa isError ile.
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

async function respond(work: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await work(), null, 2) }] };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: `Error: ${(err as Error).message}` }],
    };
  }
}

// Tarih ve filtre alanları birden fazla araçta ortak, o yüzden bir kez tanımlıyoruz.
const filterFields = {
  period: z
    .enum(periods)
    .optional()
    .describe(
      "Calendar shortcut in the user's local time. Prefer this for 'today', 'this week', 'this month', 'last month'.",
    ),
  last: z
    .string()
    .optional()
    .describe("Rolling window ending today, e.g. '7d' or '2w'. Do not combine with period."),
  since: z.string().optional().describe("Start day YYYY-MM-DD (inclusive, local time)."),
  until: z.string().optional().describe("End day YYYY-MM-DD (inclusive, local time)."),
  provider: z
    .string()
    .optional()
    .describe(`Only these tools, comma separated. Options: ${providerNames.join(", ")}.`),
  model: z
    .string()
    .optional()
    .describe(
      "Only models whose id contains one of these (case-insensitive, comma separated), e.g. 'sonnet' or 'opus,haiku'.",
    ),
};

server.registerTool(
  "get_spend_summary",
  {
    description:
      "Spend and token usage of AI coding tools (Claude Code, Codex CLI) read from local logs, " +
      "grouped by day, month, project, model or session. Returns USD cost, cache savings and token counts. " +
      "With no date filter it covers all history.",
    inputSchema: {
      by: z
        .enum(["day", "month", "project", "model", "session"])
        .describe("How to group the rows. Use session for the most expensive individual sessions."),
      ...filterFields,
      top: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Return only the first N rows; the total still covers everything."),
      anonymize: z
        .boolean()
        .optional()
        .describe(
          "Replace project paths with 'Project 1..N' (ranked by cost). Use when the answer will be shared or pasted somewhere public.",
        ),
    },
  },
  (args) => respond(() => spendSummary(realSource, args)),
);

server.registerTool(
  "check_budget",
  {
    description:
      "Checks AI coding spend against a USD limit. Defaults to the current calendar month and, " +
      "for this_month, projects the month-end total from the daily average so far. " +
      "Also returns the top 3 models by cost.",
    inputSchema: {
      limitUSD: z.number().positive().describe("The budget in USD, e.g. 20"),
      ...filterFields,
    },
  },
  (args) => respond(() => checkBudget(realSource, args)),
);

server.registerTool(
  "compare_periods",
  {
    description:
      "Compares spend between two calendar periods (default: this_month vs last_month). " +
      "For this_month vs last_month it also compares the same days of the month, because the " +
      "running month is only partly over. Returns the change in USD and percent and the five " +
      "models whose cost changed most.",
    inputSchema: {
      current: z.enum(periods).optional().describe("Default this_month"),
      previous: z.enum(periods).optional().describe("Default last_month"),
      provider: filterFields.provider,
      model: filterFields.model,
    },
  },
  (args) => respond(() => comparePeriods(realSource, args)),
);

server.registerTool(
  "list_providers",
  {
    description: "Lists the AI coding tools whose local logs tokenburn can read.",
    inputSchema: {},
  },
  () => respond(async () => ({ providers: providerNames })),
);

await server.connect(new StdioServerTransport());

// Hatırlatma: stdio server'da log için console.error kullan; console.log protokolü bozar.
