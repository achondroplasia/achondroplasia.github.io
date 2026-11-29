/* Report-only review-date audit. Lists the `lastReviewed` date on every page,
   flags pages older than 12 months, and flags a cluster where more than 20
   pages share one date. It never changes a date: deciding that a page has been
   re-checked is an editorial act, not a build step.

   Usage: node scripts/check-review-dates.mjs [--today=YYYY-MM-DD]
   Exit code is always 0 unless the content directory cannot be read. */
import fs from "node:fs";
import path from "node:path";

const DIR = path.resolve("src/content/pages");
const CLUSTER_LIMIT = 20; // flag when this many pages share one date
const MAX_AGE_DAYS = 365;

const arg = process.argv.find((a) => a.startsWith("--today="));
const today = arg ? new Date(arg.slice("--today=".length) + "T00:00:00Z") : new Date();
if (Number.isNaN(today.getTime())) {
  console.error("✗ --today must be YYYY-MM-DD");
  process.exit(1);
}

const days = (from, to) => Math.floor((to - from) / 86_400_000);
const iso = (d) => d.toISOString().slice(0, 10);

const pages = fs
  .readdirSync(DIR)
  .filter((f) => f.endsWith(".mdx") && f !== "404.mdx")
  .map((file) => {
    const text = fs.readFileSync(path.join(DIR, file), "utf8");
    const front = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    const value = front.match(/^lastReviewed:\s*(\d{4}-\d{2}-\d{2})\s*$/m)?.[1];
    return { file, value, date: value ? new Date(value + "T00:00:00Z") : null };
  })
  .sort((a, b) => a.file.localeCompare(b.file));

const width = Math.max(...pages.map((p) => p.file.length));
console.log(`Review dates as of ${iso(today)}\n`);
console.log(`${"Page".padEnd(width)}  Last reviewed  Age`);
for (const p of pages) {
  if (!p.date) {
    console.log(`${p.file.padEnd(width)}  ${"—".padEnd(13)}  missing`);
    continue;
  }
  const age = days(p.date, today);
  console.log(`${p.file.padEnd(width)}  ${iso(p.date).padEnd(13)}  ${age} days`);
}

const missing = pages.filter((p) => !p.date);
const stale = pages.filter((p) => p.date && days(p.date, today) > MAX_AGE_DAYS);
const byDate = new Map();
for (const p of pages) {
  if (!p.date) continue;
  const key = iso(p.date);
  byDate.set(key, (byDate.get(key) ?? 0) + 1);
}
const clusters = [...byDate].filter(([, n]) => n >= CLUSTER_LIMIT);

console.log("");
if (missing.length) console.log(`⚠ ${missing.length} page(s) have no lastReviewed: ${missing.map((p) => p.file).join(", ")}`);
if (stale.length) console.log(`⚠ ${stale.length} page(s) older than ${MAX_AGE_DAYS} days: ${stale.map((p) => p.file).join(", ")}`);
for (const [date, n] of clusters) console.log(`⚠ ${n} pages share the review date ${date} — check they were each actually re-read.`);
if (!missing.length && !stale.length && !clusters.length) console.log("✓ No stale dates and no bulk-stamped cluster.");
console.log("\nReport only: no dates were changed.");
