// Turns refs.json (which versions) and run.json (how much of them) into the two job lists.
import { readFileSync } from 'node:fs';

const read = name => JSON.parse(readFileSync(new URL(name, import.meta.url), 'utf8'));
const versions = Object.entries(read('refs.json')), run = read('run.json');
const machines = {
  android: { os: 'ubuntu-24.04', native: 'android-arm64' },
  windows: { os: 'windows-latest', native: 'windows-x86_64' },
};
for (const [name, commit] of versions) {
  if (!/^[a-z0-9-]+$/.test(name) || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${name}: a version needs a plain name and a full commit hash`);
}
if (!/^[a-z0-9,-]*$/.test(run.steps ?? '')) throw new Error('steps is a list of names with commas');
const targets = versions.flatMap(([version, commit]) => run.platforms.map(platform => ({ version, commit, platform, ...machines[platform] })));
const repeats = ['tor', 'direct'].flatMap(mode => Array.from({ length: run[mode] ?? 0 }, (_, index) => ({ mode, repeat: index + 1 })));

console.log(`build=${JSON.stringify(targets)}`);
console.log(`drive=${JSON.stringify(repeats.flatMap(part => targets.map(target => ({ ...target, ...part }))))}`);
console.log(`steps=${run.steps ?? 'all'}`);
