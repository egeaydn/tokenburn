import { defineConfig } from "tsup";

export default defineConfig({
  // Birden fazla giriş noktası: nesne biçiminde yazılır.
  // Anahtar (cli / mcp) çıktı dosya adı olur:
  //   src/cli.ts        → dist/cli.js   (mevcut CLI, değişmedi)
  //   src/mcp/server.ts → dist/mcp.js   (yeni MCP server)
  entry: {
    cli: "src/cli.ts",
    mcp: "src/mcp/server.ts",
  },
  format: ["esm"],
  target: "node20",
  clean: true,
  // Shebang (#!/usr/bin/env node) CLI için gerekli; MCP dosyasında da zararsız.
  banner: { js: "#!/usr/bin/env node" },
});
