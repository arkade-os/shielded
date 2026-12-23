// Joins the results.json files of a run into Markdown tables: node lab/table.mjs <folder>
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const jobs = readdirSync(process.argv[2], { recursive: true }).filter(name => name.endsWith('results.json')).sort()
  .map(name => ({ name: name.split(/[\\/]/)[0], ...JSON.parse(readFileSync(join(process.argv[2], name), 'utf8')) }));
const refs = JSON.parse(readFileSync(new URL('refs.json', import.meta.url), 'utf8')), listed = Object.keys(refs);
const text = value => String(value ?? '').replace(/\s+/g, ' ').replaceAll('|', '/').trim();
const number = value => value.toFixed(1);
const middle = list => { const sorted = [...list].sort((a, b) => a - b), half = sorted.length >> 1; return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2; };
const times = rows => rows.filter(row => row.outcome === 'ok' && row.seconds !== null).map(row => row.seconds);
/** All values of one row in one version. The values of one session share its Tor circuits and its machine, so each session's own median stands beside them. */
const cell = (here, step, name) => {
  const lists = here.map(job => job.rows.filter(row => row.step === step && row.item === name)), rows = lists.flat(), took = times(rows), count = test => rows.filter(test).length;
  if (!rows.length) return '';
  const left = here.filter(job => job.rows.some(row => row.step === step && row.item === 'the step')).length, helped = count(row => row.after);
  return [
    `${took.length ? `${number(middle(took))} s${took.length > 1 ? ` (${number(Math.min(...took))} to ${number(Math.max(...took))})` : ''}, ` : ''}${count(row => row.outcome === 'ok')} of ${rows.length}`,
    lists.filter(list => times(list).length).length > 1 && lists.some(list => list.length > 1) && `by session ${lists.map(times).filter(list => list.length).map(list => number(middle(list))).join(', ')}`,
    helped && `${helped} after a restart by the lab`,
    left && `${left} session${left > 1 ? 's' : ''} not driven`,
  ].filter(Boolean).join('; ');
};

console.log(`# What a person waits for

Median (lowest to highest) of the times that got there, and how many of how many did.

- The times are those of the page. The glass follows a little later, on the emulator by up to two seconds.
- "up to date" and "up to date again" count from the first moment that then lasted 15 s: the balance is there, nothing is being read, nothing complains, the list of payments is there. "Again" also asks for no strip and a check of the connection that passed.
- "the strip is gone" says only that. The wallet can go on reading, or complain, after it.
- "up to date again" counts what came back by itself within 180 s. After that the lab starts the app again, and the rows that follow say so.
`);
for (const [name, commit] of Object.entries(refs)) console.log(`- ${name}: ${commit.slice(0, 7)}`);
for (const platform of new Set(jobs.map(job => job.platform))) for (const mode of ['tor', 'direct']) {
  const here = jobs.filter(job => job.platform === platform && job.mode === mode), versions = [...new Set([...listed, ...here.map(job => job.version)])].filter(version => here.some(job => job.version === version));
  if (!here.length) continue;
  const items = [...new Set(here.flatMap(job => job.rows.filter(row => row.outcome !== 'says' && row.item !== 'the step').map(row => `${row.step}\t${row.item}`)))].sort((a, b) => parseInt(a) - parseInt(b));
  console.log(`\n## ${platform}, ${mode}\n\n| step | until | ${versions.join(' | ')} |\n|---|---|${versions.map(() => '---|').join('')}`);
  for (const item of items) {
    const [step, name] = item.split('\t');
    console.log(`| ${step} | ${name} | ${versions.map(version => cell(here.filter(job => job.version === version), step, name)).join(' | ')} |`);
  }
}
const missed = jobs.flatMap(job => job.rows.filter(row => row.outcome !== 'ok').map(row => `- ${job.name}: ${row.step}, ${row.item}: ${text(row.outcome)}${row.words ? `. On the screen: ${text(row.words).slice(0, 260)}` : ''}${row.picture ? ` (${text(row.picture)})` : ''}`));
if (missed.length) console.log(`\n## What did not get there, and what the page says without a network\n\n${missed.join('\n')}`);
const errors = jobs.flatMap(job => job.rows.filter(row => row.errors).map(row => `- ${job.name}: ${row.step}, ${row.item}: ${row.errors.map(text).join('; ')}`));
if (errors.length) console.log(`\n## Errors shown on the way\n\n${errors.join('\n')}`);
const notes = jobs.flatMap(job => job.notes.map(({ at, text: said }) => `- ${job.name} at ${at} s: ${text(said).slice(0, 400)}`));
if (notes.length) console.log(`\n<details><summary>Notes</summary>\n\n${notes.join('\n')}\n\n</details>`);
