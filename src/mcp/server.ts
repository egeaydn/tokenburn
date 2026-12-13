// ============================================================================
// tokenburn MCP server — ADIM 4: gerçek tokenburn verisini Claude'a açan araçlar
//
// Önceki adımdaki "add" testi yerine artık tokenburn'ün kendi veri katmanını
// (providers + core) kullanan iki araç var:
//   1. get_spend_summary  → gün/ay/proje/modele göre harcama özeti
//   2. list_providers     → hangi AI araçlarının logları okunabiliyor
//
// Not: CLI'daki selectRecords fonksiyonu cli.ts içinde olduğu için buraya
// küçük bir kopyasını yazdık. Sonraki adımda ortak bir modüle taşıyabiliriz.
// ============================================================================

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// Projenin mevcut modülleri. Bunlar CLI'ı çalıştırmadan doğrudan kullanılabilir.
import { aggregate, totalOf } from "../core/aggregate.js";
import { filterByDate, parseLast } from "../core/filter.js";
import { providerNames, selectProviders } from "../providers/index.js";
import type { UsageRecord } from "../providers/types.js";

const server = new McpServer({
  name: "tokenburn",
  version: "0.1.2",
});

// ----------------------------------------------------------------------------
// Yardımcı fonksiyon: seçilen sağlayıcılardan tüm kullanım kayıtlarını okur.
//
// "async function*" bir "akış" (generator) fonksiyonudur: kayıtları tek tek
// üretir, hepsini bellekte tutmaz. "yield*" ise başka bir akışın tüm
// elemanlarını buradan geçirir.
// provider verilmezse undefined gider ve selectProviders hepsini seçer.
// ----------------------------------------------------------------------------
async function* readRecords(provider?: string): AsyncGenerator<UsageRecord> {
  const names = provider ? provider.split(",").map((s) => s.trim()) : undefined;
  for (const p of selectProviders(names)) {
    yield* p.read();
  }
}

// ----------------------------------------------------------------------------
// ARAÇ 1: get_spend_summary
//
// Claude "bu ay ne kadar harcadım?" gibi bir soru sorduğunda bu aracı çağırır.
// Girdiler (inputSchema) Claude'a hangi parametreleri gönderebileceğini söyler.
// ----------------------------------------------------------------------------
server.registerTool(
  "get_spend_summary",
  {
    description:
      "AI kodlama araçlarının (Claude Code, Codex) harcamasını gruplara göre özetler. " +
      "Gün, ay, proje veya model bazında token ve USD maliyeti döndürür.",
    inputSchema: {
      // z.enum: yalnızca bu dört değerden biri kabul edilir. Claude yanlış bir
      // değer yollarsa SDK isteği daha işlemeden reddeder.
      by: z.enum(["day", "month", "project", "model"]).describe("Hangi açıdan gruplanacağı"),

      // optional(): bu parametre zorunlu değil.
      last: z
        .string()
        .optional()
        .describe("Son kaç gün/hafta, örn. '7d' veya '2w'. Verilmezse tüm kayıtlar."),
      provider: z
        .string()
        .optional()
        .describe(
          `Sadece bu araçlar. Seçenekler: ${providerNames.join(", ")}. Virgülle birden fazla olabilir.`,
        ),
      top: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Sadece ilk N satırı döndür (örn. en çok harcayan 5 proje)."),
    },
  },
  async ({ by, last, provider, top }) => {
    try {
      // parseLast("7d") → 7 gün öncesinin başlangıcı. Verilmemişse undefined.
      const since = last ? parseLast(last) : undefined;

      // Kayıtları oku → tarihe göre süz → grupla.
      // Her adım bir akış olduğu için hepsi tembel (lazy) çalışır.
      const records = filterByDate(readRecords(provider), { since });
      const rows = await aggregate(records, by);

      // totalOf tüm satırları toplayıp tek bir "Total" satırı üretir.
      const total = totalOf(rows);
      const shown = top ? rows.slice(0, top) : rows;

      const payload = {
        by,
        since: since?.toISOString() ?? null,
        total: {
          costUSD: Number(total.costUSD.toFixed(4)),
          inputTokens: total.inputTokens,
          outputTokens: total.outputTokens,
          cacheReadTokens: total.cacheReadTokens,
          cacheWriteTokens: total.cacheWriteTokens,
        },
        rows: shown.map((r) => ({
          key: r.key,
          costUSD: Number(r.costUSD.toFixed(4)),
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
          providers: r.providers,
          // Fiyatı bilinmeyen modeller maliyete dahil edilmez; Claude'un bunu bilmesi iyi olur.
          unpricedModels: r.unpricedModels,
        })),
      };

      // Claude metin olarak okur. JSON'u okunabilir olsun diye girintiliyoruz.
      return {
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      };
    } catch (err) {
      // Hata olursa server'ı çökertmek yerine Claude'a "hata oldu" bilgisini veriyoruz.
      // isError: true, Claude'un bunu başarılı sonuç gibi yorumlamasını engeller.
      return {
        isError: true,
        content: [{ type: "text", text: `Hata: ${(err as Error).message}` }],
      };
    }
  },
);

// ----------------------------------------------------------------------------
// ARAÇ 2: list_providers
//
// Girdi almayan bir araç. Claude önce hangi araçların desteklendiğini
// öğrenmek isteyebilir. Parametresiz araçlarda inputSchema'yı boş bırakırız.
// ----------------------------------------------------------------------------
server.registerTool(
  "list_providers",
  {
    description: "tokenburn'ün okuyabildiği AI kodlama araçlarının listesini döndürür.",
    inputSchema: {},
  },
  async () => {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ providers: providerNames }, null, 2),
        },
      ],
    };
  },
);

// ----------------------------------------------------------------------------
// Server'ı stdio üzerinden başlatıyoruz (Adım 3'tekiyle aynı mantık).
// ----------------------------------------------------------------------------
const transport = new StdioServerTransport();
await server.connect(transport);

//  Yine hatırlatma: log'lar için console.error kullan, console.log değil.
// console.error("tokenburn MCP başladı");
