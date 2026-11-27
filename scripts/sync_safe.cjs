#!/usr/bin/env node
/**
 * Safe schedule sync: Google Sheets -> MongoDB. Never deletes anything.
 *
 *   node scripts/sync_safe.cjs            # dry run: report only
 *   node scripts/sync_safe.cjs --apply    # write changes
 *   node scripts/sync_safe.cjs --batch 2025-29 --apply
 *
 * Unlike sync_check_update.cjs (delete batch + insert), this:
 *  - matches sheet names to existing students when the roll-number list
 *    lacks them (e.g. direct second-year entries), instead of creating
 *    EXT- placeholders and dropping the real record
 *  - keeps fields the sheet doesn't have (rollPending, officialRollNo, cohort)
 *  - skips roll numbers that belong to another batch
 *  - leaves students missing from the sheet untouched (listed in the report)
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../server/.env') });
const mongoose = require('mongoose');
const Student = require('../server/models/Student.cjs');
const { getCsvUrl, fetchCsvText, parseCsvData, tidyName } = require('../server/utils/parser.cjs');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const onlyBatch = args.includes('--batch') ? args[args.indexOf('--batch') + 1] : null;
const KEEP = ['rollPending', 'officialRollNo'];

const nameKey = (n) => tidyName(n).toLowerCase().replace(/[^a-z]/g, '');
const strip = ({ _id, __v, createdAt, updatedAt, ...rest }) => rest;
// Key order differs between DB documents and parsed rows: compare sorted
const sorted = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '').sort(([x], [y]) => x.localeCompare(y)));
const examsSig = (s) => JSON.stringify({
  name: s.name,
  theory: (s.theory || []).map((e) => sorted(strip(e))),
  practical: (s.practical || []).map((e) => sorted(strip(e))),
});

async function syncBatch(batch, urls) {
  const [mappingCsv, theoryCsv, practicalCsv] = await Promise.all([
    urls.mappingUrl ? fetchCsvText(getCsvUrl(urls.mappingUrl)) : '',
    fetchCsvText(getCsvUrl(urls.theoryUrl)),
    fetchCsvText(getCsvUrl(urls.practicalUrl)),
  ]);
  const dbStudents = await Student.find({ batch }).lean();
  const quiet = console.log;
  console.log = () => {};
  const parsed = await parseCsvData(mappingCsv, theoryCsv, practicalCsv, {
    batch,
    knownStudents: mappingCsv ? [] : dbStudents.map(({ rollNo, name, cohort }) => ({ rollNo, name, cohort })),
  });
  console.log = quiet;

  const byRoll = new Map(dbStudents.map((s) => [String(s.rollNo), s]));
  const byName = new Map();
  for (const s of dbStudents) {
    const k = nameKey(s.name);
    byName.set(k, byName.has(k) ? null : s); // null = ambiguous, don't guess
  }
  const otherBatch = new Map(
    (await Student.find({ batch: { $ne: batch } }, 'rollNo batch').lean()).map((s) => [String(s.rollNo), s.batch])
  );

  const report = { batch, unchanged: 0, updated: [], added: [], renamedMatch: [], skippedOtherBatch: [], untouched: [] };
  const ops = [];
  const matched = new Set();

  for (const p of parsed) {
    let roll = String(p.rollNo);
    let existing = byRoll.get(roll);
    if (!existing) {
      const byN = byName.get(nameKey(p.name));
      if (byN && !matched.has(String(byN.rollNo))) {
        existing = byN;
        report.renamedMatch.push(`${p.name}: ${roll} -> ${byN.officialRollNo || byN.rollNo}`);
        roll = String(byN.rollNo);
      }
    }
    if (!existing && otherBatch.has(roll)) {
      report.skippedOtherBatch.push(`${roll} ${p.name} (in ${otherBatch.get(roll)})`);
      continue;
    }
    if (existing && matched.has(roll)) continue; // two sheet rows for one student
    matched.add(roll);

    const doc = { ...strip(p), rollNo: roll, batch, name: existing?.name || p.name };
    if (existing) {
      for (const k of KEEP) if (existing[k] !== undefined) doc[k] = existing[k];
      if (!doc.cohort && existing.cohort) doc.cohort = existing.cohort;
      if (examsSig(existing) === examsSig(doc)) {
        report.unchanged++;
        continue;
      }
      report.updated.push(roll);
    } else {
      report.added.push(`${roll} ${p.name}`);
    }
    ops.push({ replaceOne: { filter: { rollNo: roll }, replacement: doc, upsert: true } });
  }
  report.untouched = dbStudents
    .filter((s) => !matched.has(String(s.rollNo)))
    .map((s) => `${s.officialRollNo || s.rollNo} ${s.name}`);

  if (apply && ops.length) await Student.bulkWrite(ops, { ordered: false });
  return report;
}

async function main() {
  const config = require('../server/config.json');
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  try {
    for (const [batch, urls] of Object.entries(config.batches || {})) {
      if (onlyBatch && batch !== onlyBatch) continue;
      if (!urls.theoryUrl || !urls.practicalUrl) {
        console.log(`\n${batch}: no sheet links, skipped`);
        continue;
      }
      const r = await syncBatch(batch, urls);
      console.log(`\n== ${batch}: ${r.updated.length} updated, ${r.added.length} new, ${r.unchanged} unchanged`);
      if (r.renamedMatch.length) console.log(`  matched by name (kept their roll no.): ${r.renamedMatch.length}`);
      r.renamedMatch.forEach((l) => console.log(`    ${l}`));
      r.added.forEach((l) => console.log(`  + ${l}`));
      r.skippedOtherBatch.forEach((l) => console.log(`  skip ${l}`));
      if (r.untouched.length) console.log(`  not in sheet (left as is): ${r.untouched.join(' | ')}`);
    }
    console.log(apply ? '\nApplied.' : '\nDry run: nothing written. Add --apply to write.');
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error('Sync failed:', err.message);
  process.exit(1);
});
