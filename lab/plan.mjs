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
// One list of steps for every session, or several that the repeats take in turn.
const lists = [run.steps ?? 'all'].flat();
if (!lists.every(list => /^[a-z0-9,-]+$/.test(list))) throw new Error('steps is a list of names with commas');
const targets = versions.flatMap(([version, commit]) => Object.keys(machines).filter(platform => run[platform]).map(platform => ({ version, commit, platform, ...machines[platform] })));
const sessions = targets.flatMap(target => ['tor', 'direct'].flatMap(mode => Array.from({ length: run[target.platform][mode] ?? 0 }, (_, index) => ({ ...target, mode, repeat: index + 1, steps: lists[index % lists.length] }))));

console.log(`build=${JSON.stringify(targets)}`);
console.log(`drive=${JSON.stringify(sessions.sort((a, b) => a.repeat - b.repeat))}`);
