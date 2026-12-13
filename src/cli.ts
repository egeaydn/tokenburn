import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Command, InvalidArgumentError, Option } from "commander";
import pc from "picocolors";
import pkg from "../package.json" with { type: "json" };
import { aggregate, bucketKey, type GroupBy, totalOf } from "./core/aggregate.js";
import { diagnose, renderDoctor } from "./core/doctor.js";
import { filterByDate, filterByModel, parseDate, parseLast } from "./core/filter.js";
import { shortenPaths } from "./core/paths.js";
import { buildReport } from "./core/report.js";
import { renderCsv } from "./output/csv.js";
import { renderHtml } from "./output/html.js";
import { renderJson } from "./output/json.js";
import { renderTable } from "./output/table.js";
import { providerNames, selectProviders } from "./providers/index.js";
import type { UsageRecord } from "./providers/types.js";

interface Options {
  since?: string;
  until?: string;
  provider?: string;
  json?: boolean;
  csv?: boolean;
  budget?: number;
  last?: string;
  model?: string;
  top?: number;
  sort?: "cost" | "key";
  watch?: number | true;
}

interface ReportOptions extends Options {
  output: string;
  open?: boolean;
  anonymize?: boolean;
}

function selectRecords(opts: Options) {
  if (opts.last && (opts.since || opts.until)) {
    throw new Error("--last cannot be combined with --since or --until.");
  }
  const since = opts.last ? parseLast(opts.last) : opts.since ? parseDate(opts.since) : undefined;
  const until = opts.until ? parseDate(opts.until, true) : undefined;
  if (since && until && since > until) throw new Error("--since must not be after --until.");
  const names = opts.provider?.split(",").map((s) => s.trim());
  const dated = filterByDate(allRecords(names), { since, until });
  return opts.model
    ? filterByModel(
        dated,
        opts.model.split(",").map((s) => s.trim()),
      )
    : dated;
}

function openInBrowser(file: string) {
  const [cmd, args]: [string, string[]] =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", "", file]]
      : process.platform === "darwin"
        ? ["open", [file]]
        : ["xdg-open", [file]];
  spawn(cmd, args, { detached: true, stdio: "ignore" })
    .on("error", () => {})
    .unref();
}

async function report(opts: ReportOptions) {
  const data = await buildReport(selectRecords(opts), { anonymize: opts.anonymize });
  const file = resolve(opts.output);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, renderHtml(data));
  console.log(`${pc.green("Report written:")} ${file}`);
  console.log(pc.dim("Generated locally. The file makes no network requests."));
  if (opts.open) openInBrowser(file);
}

async function* allRecords(names: string[] | undefined): AsyncGenerator<UsageRecord> {
  for (const p of selectProviders(names)) yield* p.read();
}

async function run(by: GroupBy, label: string, opts: Options) {
  const rows = await aggregate(selectRecords(opts), by);
  if (opts.sort === "cost")
    rows.sort((a, b) => b.costUSD - a.costUSD || a.key.localeCompare(b.key));
  else if (opts.sort === "key") rows.sort((a, b) => a.key.localeCompare(b.key));
  const total = totalOf(rows);
  const spent = total.costUSD;
  const shown = opts.top ? rows.slice(0, opts.top) : rows;
  if (opts.json) {
    console.log(renderJson(shown, total));
  } else if (opts.csv) {
    console.log(renderCsv(shown, total));
  } else if (rows.length === 0) {
    console.log(pc.yellow("No usage data found."));
  } else {
    const isProject = by === "project";
    const isSession = by === "session";
    const short = isProject ? shortenPaths(shown.map((r) => r.key)) : undefined;
    // A session id alone says nothing: show the project it ran in plus the id's first 8 chars.
    const shortProjects = isSession ? shortenPaths(shown.flatMap((r) => r.projects)) : undefined;
    const sessionLabel = new Map(
      shown.map((r) => [
        r.key,
        `${shortProjects?.get(r.projects[0] ?? "") ?? r.projects[0] ?? "?"} ${r.key.slice(0, 8)}`,
      ]),
    );
    console.log(
      renderTable(shown, total, {
        label,
        detail: isProject || isSession || by === "model" ? "tools" : "models",
        displayKey: isSession
          ? (key) => sessionLabel.get(key) ?? key
          : short && ((key) => short.get(key) ?? key),
      }),
    );
  }
  // The table prints its own footnote; machine formats get the warning on stderr.
  if ((opts.json || opts.csv) && total.unpricedModels.length > 0) {
    console.error(
      pc.yellow(`Price unknown for: ${total.unpricedModels.join(", ")} (not included in cost).`),
    );
  }
  // stderr keeps --json/--csv stdout parseable; exit 1 lets CI fail on overspend.
  if (opts.budget !== undefined && spent > opts.budget) {
    console.error(
      pc.red(`Over budget: $${spent.toFixed(2)} spent, limit $${opts.budget.toFixed(2)}.`),
    );
    process.exitCode = 1;
  }
}

const defaultWatchSeconds = 5;

/** Runs once, or with --watch redraws the screen every N seconds until Ctrl+C. */
async function runOrWatch(by: GroupBy, label: string, opts: Options) {
  if (opts.watch === undefined) return run(by, label, opts);
  const seconds = opts.watch === true ? defaultWatchSeconds : opts.watch;
  for (;;) {
    process.stdout.write("[2J[H");
    await run(by, label, opts);
    console.log(pc.dim(`Refreshing every ${seconds}s. Ctrl+C to stop.`));
    await new Promise((done) => setTimeout(done, seconds * 1000));
  }
}

function parseTop(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("must be a positive integer.");
  return n;
}

function parseBudget(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0)
    throw new InvalidArgumentError("must be a non-negative number.");
  return n;
}

function withFilters(cmd: Command): Command {
  return cmd
    .option("--since <date>", "only usage on or after this day (YYYY-MM-DD)")
    .option("--until <date>", "only usage on or before this day (YYYY-MM-DD)")
    .option("--provider <names>", `comma separated: ${providerNames.join(", ")}`)
    .option("--model <names>", "only models whose name contains one of these (comma separated)")
    .option("--last <n>", "only the last N days (7d) or weeks (2w), today included");
}

function withCommonOptions(cmd: Command): Command {
  return withFilters(cmd)
    .option("--json", "machine readable output")
    .addOption(
      new Option("--csv", "comma-separated output with a header and total").conflicts("json"),
    )
    .option(
      "--top <n>",
      "show only the first n rows (biggest spenders for project/model)",
      parseTop,
    )
    .addOption(
      new Option("--sort <by>", "row order: cost (biggest first) or key (alphabetical)").choices([
        "cost",
        "key",
      ]),
    )
    .addOption(
      new Option("--watch [seconds]", "redraw every N seconds (default 5)")
        .argParser(parseTop)
        .conflicts(["json", "csv"]),
    )
    .option("--budget <usd>", "exit with code 1 if total cost exceeds this amount", parseBudget);
}

const program = new Command();
program
  .name("tokenburn")
  .description("Local spend tracker for AI coding tools. Nothing leaves your machine.")
  .version(pkg.version);

withCommonOptions(
  program.command("daily", { isDefault: true }).description("Usage and cost per day (default)"),
).action((o) => runOrWatch("day", "Date", o));
withCommonOptions(program.command("monthly").description("Usage and cost per month")).action((o) =>
  runOrWatch("month", "Month", o),
);

withCommonOptions(
  program.command("project").description("Usage and cost per project (working directory)"),
).action((o) => runOrWatch("project", "Project", o));

withCommonOptions(program.command("model").description("Usage and cost per model")).action((o) =>
  runOrWatch("model", "Model", o),
);

withCommonOptions(
  program.command("session").description("Usage and cost per session, biggest first"),
).action((o) => runOrWatch("session", "Session", o));

withCommonOptions(program.command("today").description("Usage and cost for today")).action((o) =>
  runOrWatch("day", "Date", { ...o, last: "1d" }),
);
withCommonOptions(program.command("week").description("Usage and cost for the last 7 days")).action(
  (o) => runOrWatch("day", "Date", { ...o, last: "7d" }),
);

withCommonOptions(
  program.command("month").description("Usage and cost since the 1st of this month"),
).action((o) => runOrWatch("day", "Date", { ...o, since: `${bucketKey(new Date(), "month")}-01` }));

withFilters(
  program.command("report").description("Write a self-contained HTML report (works offline)"),
)
  .option("-o, --output <file>", "where to write the report", "tokenburn-report.html")
  .option("--open", "open the report in your browser when done")
  .option("--anonymize", "replace project names with Project 1, 2, ... for safe sharing")
  .action((o) => report(o));

program
  .command("doctor")
  .description("Check which tools' logs were found and how much usage they contain")
  .option("--json", "machine readable output")
  .action(async (o: { json?: boolean }) => {
    const reports = await diagnose(selectProviders());
    console.log(
      o.json
        ? JSON.stringify(reports, null, 2)
        : renderDoctor(reports, {
            version: pkg.version,
            node: process.version,
            platform: process.platform,
          }),
    );
  });

try {
  await program.parseAsync();
} catch (err) {
  console.error(pc.red(err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
}
