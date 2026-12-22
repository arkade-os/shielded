import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BUNDLED_CACHE, BUNDLED_RELEASE, bundledProvingFiles, copyProvingFiles, main, prepareProvingCache } from './native-frontend.mjs';

const root = new URL('..', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('rollup-keys/genesis-4.json', root), 'utf8'));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'bundled-proving-'));
  mkdirSync(join(dir, 'rollup-keys'));
  writeFileSync(join(dir, 'rollup-keys', 'genesis-4.json'), readFileSync(new URL('rollup-keys/genesis-4.json', root)));
  return dir;
};
// A scratch root whose manifest pins four files small enough to write here, so a whole run of the tool needs no 31 MB and no network.
const pinSmallFiles = dir => {
  const names = bundledProvingFiles(manifest).map(file => file.name);
  mkdirSync(join(dir, BUNDLED_CACHE), { recursive: true });
  for (const name of names) writeFileSync(join(dir, BUNDLED_CACHE, name), name);
  const circuit = name => ({ files: Object.fromEntries(names.filter(held => held.startsWith(name + '.')).map(held => [held, sha(held)])) });
  writeFileSync(join(dir, 'rollup-keys', 'genesis-4.json'), JSON.stringify({ circuits: { 'epoch-spend': circuit('epoch-spend'), 'epoch-join': circuit('epoch-join') } }));
  return names;
};

test('the pinned manifest names exactly the two circuits a payment proves with, wasm and key', () => {
  const wanted = bundledProvingFiles(manifest);
  assert.deepEqual(wanted.map(file => file.name), ['epoch-spend.wasm', 'epoch-spend.zkey', 'epoch-join.wasm', 'epoch-join.zkey']);
  for (const file of wanted) assert.equal(file.digest, manifest.circuits[file.name.split('.')[0]].files[file.name]);
  assert.equal(BUNDLED_RELEASE, 'https://github.com/arkade-os/shielded/releases/download/rollup-genesis-4-keys');
});

test('a cached file that matches is not loaded again, and the native page gets the four digests and nothing else', () => {
  const dir = scratch();
  try {
    const wanted = bundledProvingFiles(manifest), cache = join(dir, BUNDLED_CACHE);
    mkdirSync(cache, { recursive: true });
    for (const file of wanted) writeFileSync(join(cache, file.name), Buffer.from(file.digest, 'hex'));
    let downloads = 0;
    const download = () => { downloads++; };
    assert.throws(() => prepareProvingCache(dir, { download }), /epoch-spend\.wasm does not match the pinned manifest/);
    assert.equal(downloads, 1, 'a cached file with the wrong bytes is loaded again');
    for (const file of wanted) writeFileSync(join(cache, file.name), file.name);
    const files = name => ({ files: Object.fromEntries(wanted.filter(file => file.name.startsWith(name + '.')).map(file => [file.name, sha(file.name)])) });
    writeFileSync(join(dir, 'rollup-keys', 'genesis-4.json'), JSON.stringify({ circuits: { 'epoch-spend': files('epoch-spend'), 'epoch-join': files('epoch-join') } }));
    downloads = 0;
    const staged = prepareProvingCache(dir, { download });
    assert.equal(downloads, 0, 'every file already matches, so nothing is loaded again');
    copyProvingFiles(dir, staged);
    assert.deepEqual(readdirSync(join(dir, 'app/dist/proving')).sort(), staged.map(file => file.digest + '.bin').sort());
    for (const file of staged) assert.equal(sha(readFileSync(join(dir, 'app/dist/proving', file.digest + '.bin'))), file.digest);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a whole run leaves exactly the four pinned files in the page, and stops if it does not', () => {
  const dir = scratch();
  try {
    const names = pinSmallFiles(dir);
    main(dir, { build: () => {} });
    assert.deepEqual(readdirSync(join(dir, 'app/dist/proving')).sort(), names.map(name => sha(name) + '.bin').sort());
    for (const name of names) assert.equal(sha(readFileSync(join(dir, 'app/dist/proving', sha(name) + '.bin'))), sha(name));
    const changed = () => writeFileSync(join(dir, BUNDLED_CACHE, 'epoch-spend.zkey'), 'other bytes, written while the page was building');
    assert.throws(() => main(dir, { build: changed }), /epoch-spend\.zkey/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the tool stages the files when it is started through a link to the repository', () => {
  const dir = scratch(), link = dir + '-link';
  try {
    mkdirSync(join(dir, 'tools'));
    copyFileSync(new URL('native-frontend.mjs', import.meta.url), join(dir, 'tools', 'native-frontend.mjs'));
    symlinkSync(dir, link, 'junction');
    const result = spawnSync(process.execPath, [join(link, 'tools', 'native-frontend.mjs')], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, new RegExp(BUNDLED_CACHE.replace('.', '\\.').replace('/', '[\\\\/]')));
  } finally { rmSync(link, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); }
});

test('a build without the files says which are missing and where they belong', () => {
  const dir = scratch();
  try {
    assert.throws(() => prepareProvingCache(dir, { download: () => { throw new Error('fetch failed'); } }), error => {
      for (const name of ['epoch-spend.wasm', 'epoch-spend.zkey', 'epoch-join.wasm', 'epoch-join.zkey', BUNDLED_CACHE, 'without a network']) assert.ok(error.message.includes(name), name);
      return true;
    });
    assert.throws(() => prepareProvingCache(dir), error => {
      assert.match(error.message, /tools\/fetch-rollup-keys\.mjs/, 'the download step is named, not the release it was asking for');
      assert.doesNotMatch(error.message, new RegExp(BUNDLED_RELEASE.replace(/[./]/g, '\\$&') + ' answered'));
      return true;
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
