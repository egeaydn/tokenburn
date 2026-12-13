import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { diagnose, renderDoctor } from "../src/core/doctor.js";
import { claudeCodeProvider } from "../src/providers/claude-code.js";
import { codexProvider } from "../src/providers/codex.js";
import type { Provider } from "../src/providers/types.js";

const fixtures = fileURLToPath(new URL("./fixtures", import.meta.url));
const meta = { version: "9.9.9", node: "v22.0.0", platform: "linux" };

describe("diagnose", () => {
  it("summarises what each provider found in the fixtures", async () => {
    const [claude, codex] = await diagnose([
      claudeCodeProvider([join(fixtures, "claude")]),
      codexProvider(join(fixtures, "codex")),
    ]);
    expect(claude?.name).toBe("claude-code");
    expect(claude?.location).toBe(join(fixtures, "claude"));
    expect(claude?.records).toBeGreaterThan(0);
    expect(claude?.first).toBe("2026-10-12");
    expect(claude?.models).toContain("future-model-9");
    expect(claude?.unpricedModels).toEqual(["future-model-9"]);

    expect(codex?.sessions).toBe(2);
    expect(codex?.records).toBe(8);
    expect(codex?.unpricedModels).toEqual(["gpt-6-mystery"]);
  });

  it("reports an empty folder as no records, not as an error", async () => {
    const empty = mkdtempSync(join(tmpdir(), "tokenburn-empty-"));
    const [r] = await diagnose([claudeCodeProvider([empty])]);
    expect(r).toMatchObject({ records: 0, sessions: 0, models: [] });
    expect(r?.error).toBeUndefined();
    expect(r?.first).toBeUndefined();
  });

  it("captures a failing provider and still checks the others", async () => {
    const broken: Provider = {
      name: "broken",
      // biome-ignore lint/correctness/useYield: simulates a provider that fails immediately.
      async *read() {
        throw new Error("disk on fire");
      },
    };
    const [a, b] = await diagnose([broken, codexProvider(join(fixtures, "codex"))]);
    expect(a?.error).toBe("disk on fire");
    expect(b?.records).toBe(8);
  });
});

describe("renderDoctor", () => {
  it("prints findings, a hint for empty providers and a summary", async () => {
    const empty = mkdtempSync(join(tmpdir(), "tokenburn-empty-"));
    const out = renderDoctor(
      await diagnose([codexProvider(join(fixtures, "codex")), claudeCodeProvider([empty])]),
      meta,
    );
    expect(out).toContain("tokenburn 9.9.9 · node v22.0.0 · linux");
    expect(out).toContain("8 requests in 2 sessions");
    expect(out).toContain("no price:    gpt-6-mystery");
    expect(out).toContain("found:       no usage data");
    expect(out).toContain("set CLAUDE_CONFIG_DIR");
    expect(out).toContain("1 of 2 tools have usage data.");
  });

  it("says so when nothing was found anywhere", async () => {
    const empty = mkdtempSync(join(tmpdir(), "tokenburn-empty-"));
    const out = renderDoctor(await diagnose([codexProvider(empty)]), meta);
    expect(out).toContain("No usage data found for any tool.");
  });
});
