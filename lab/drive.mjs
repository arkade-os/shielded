// Drives one app through a list of steps by its own page and records what the page says, and when.
//   node lab/drive.mjs <android|windows> <tor|direct> <repeat> <version> <folder with the app> <folder for the results> [steps]
import { resolve4 } from 'node:dns/promises';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { pc, phone } from './devices.mjs';
import { inPage } from './page.mjs';

const [platform, mode, repeat, version, kept, out, only = 'all'] = process.argv.slice(2);
const LIMIT = 180, SLOW_LIMIT = 300;
const now = () => Date.now(), sleep = ms => new Promise(done => setTimeout(done, ms)), seconds = ms => Math.round(ms / 100) / 10;
const started = now(), rows = [], notes = [], events = [], stalls = [];
mkdirSync(out, { recursive: true });
const save = finished => writeFileSync(join(out, 'results.json'), JSON.stringify({ version, platform, mode, repeat: Number(repeat), started: new Date(started).toISOString(), finished, notes, rows }, null, 1));
const note = text => { notes.push({ at: seconds(now() - started), text }); console.log(`  (${text})`); save(); };
const device = (platform === 'android' ? phone : pc)(kept, note);

// The page, over its debugging port.
const source = `(${inPage})()`, waiting = new Map();
let socket, calls = 0, skew = 0, doc = 0, seen = 0, first = 0, paint, trouble = '', sensitive = false, pictures = 0;
const page = {
  call(method, params = {}, limit = 10_000) {
    if (socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('the page is not there'));
    return new Promise((done, fail) => {
      const id = ++calls, end = (how, value) => { clearTimeout(timer); waiting.delete(id); how(value); };
      const timer = setTimeout(end, limit, fail, new Error(`the page did not answer for ${limit / 1000} s`));
      waiting.set(id, ({ result, error }) => error ? end(fail, new Error(error.message)) : end(done, result));
      socket.send(JSON.stringify({ id, method, params }));
    });
  },
  async run(expression, limit) {
    const { result, exceptionDetails } = await page.call('Runtime.evaluate', { expression, returnByValue: true }, limit);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  },
  async attach() {
    if (socket?.readyState === WebSocket.OPEN) return;
    const list = await (await fetch(`http://127.0.0.1:${await device.port()}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
    const target = list.find(item => item.type === 'page' && /tauri/.test(item.url));
    if (!target) throw new Error('the app has no page yet');
    const next = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((done, fail) => { next.onopen = done; next.onerror = () => fail(new Error('the page refused')); setTimeout(fail, 5000, new Error('the page refused')); });
    next.onmessage = ({ data }) => { const message = JSON.parse(data); waiting.get(message.id)?.(message); };
    next.onclose = () => { if (socket === next) socket = undefined; for (const end of [...waiting.values()]) end({ error: { message: 'the page went away' } }); };
    socket = next;
    await page.call('Page.enable');
    await page.call('Page.addScriptToEvaluateOnNewDocument', { source });
    await page.run(source);
    const asked = now(), there = await page.run('Date.now()');
    skew = there - (asked + now()) / 2;
  },
  drop() { socket?.close(); socket = undefined; },
};

async function pump() {
  try {
    await page.attach();
    const asked = now(), got = await page.run(`window.__lab?.take(${doc}, ${seen})`), took = now() - asked;
    if (took > 1000) stalls.push({ t: asked, ms: took });
    if (!got) return void await page.run(source);
    doc = got.doc;
    paint = got.paint && got.paint - skew;
    for (const { n, t, ...facts } of got.events) {
      seen = n;
      events.push({ t: t - skew, ...facts });
      appendFileSync(join(out, 'timeline.jsonl'), `${JSON.stringify({ at: seconds(t - skew - started), ...facts })}\n`);
    }
  } catch (error) {
    trouble = error.message;
    if (/adb|not found|offline/.test(trouble) && !await device.there()) { note('the phone itself is gone, which is a fault of the lab and not of the app'); save('the phone ended'); process.exit(1); }
    if (/did not answer/.test(trouble)) stalls.push({ t: now() - 10_000, ms: 10_000 });
  }
}
const state = () => events[events.length - 1] ?? {};

/** The first moment from `from` on at which the page passes `test`; undefined after `limit` seconds. */
async function waitFor(test, from, limit = LIMIT, each) {
  for (let next = first; ;) {
    await pump();
    for (; next < events.length; next++) {
      if ((events[next + 1]?.t ?? Infinity) > from && test(events[next])) return { ...events[next], t: Math.max(from, events[next].t) };
    }
    if (now() > from + limit * 1000) return undefined;
    await each?.();
    await sleep(200);
  }
}
const watch = until => waitFor(() => false, now(), Math.max(0, until - now()) / 1000);
const look = () => page.run('window.__lab.look()').catch(error => ({ text: `(${error.message})`, buttons: [] }));

async function shot(name) {
  const file = `${String(++pictures).padStart(3, '0')}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.png`;
  try {
    sensitive = await page.run('window.__lab.hasPhrase()').catch(() => sensitive);
    if (sensitive) return 'none, the page shows words that stay private';
    // An emulator draws without a graphics chip and is a moment behind its page.
    if (platform === 'android') await sleep(2000);
    writeFileSync(join(out, file), await device.picture(page));
    return file;
  } catch (error) { return `none, ${error.message}`; }
}

function record(step, item, { from, to, limit = LIMIT, outcome, ...more }) {
  const end = to ?? now(), during = events.slice(first).filter(event => event.t >= from && event.t <= end);
  const said = during.map(event => [seconds(event.t - from), [event.connection, event.title, event.balance, event.live, event.sheet && `in the sheet: ${event.sheet}`].filter(Boolean).join(' · ')]).filter(([, text], index, list) => text !== list[index - 1]?.[1]);
  const stall = Math.max(0, ...stalls.filter(item => item.t >= from && item.t <= end).map(item => item.ms));
  const errors = [...new Set(during.flatMap(event => [event.connection, ...event.live.split(' | ')]).filter(text => PROBLEM.test(text)).map(text => text.slice(0, 160)))];
  const row = { step, item, start: new Date(from).toISOString(), end: new Date(end).toISOString(), seconds: to === undefined ? null : seconds(to - from), outcome: outcome ?? (to === undefined ? `not within ${limit} s` : 'ok'), ...more, ...(errors.length && { errors }), ...(stall && { silent: seconds(stall) }), said: said.slice(-25) };
  rows.push(row); save();
  console.log(`${step} | ${item} | ${row.seconds ?? '-'} | ${row.outcome}${more.words ? ` | ${more.words.slice(0, 300)}` : ''}`);
  return row;
}
async function reach(step, item, test, from, { limit = LIMIT, each } = {}) {
  const hit = await waitFor(test, from, limit, each);
  record(step, item, { from, to: hit?.t, limit, ...(!hit && { words: (await look()).text, picture: await shot(`${step} ${item}`) }) });
  return hit;
}

const find = (pattern, root = '') => page.run(`window.__lab?.find(${JSON.stringify(pattern.source)}, ${JSON.stringify(pattern.flags)}, ${JSON.stringify(root)})`).catch(() => undefined);
/** Presses the control a person would press and returns the moment the page felt it. */
async function press(pattern, { limit = 20, root } = {}) {
  const there = async () => root && await find(pattern, root) || await find(pattern);
  let missed = 0, covered;
  for (const until = now() + limit * 1000; now() < until && missed < 3;) {
    let spot = await there();
    if (spot) { await device.ready(page); spot = await there(); }
    covered = spot?.covered;
    if (spot && !covered) {
      const before = await page.run('performance.timeOrigin').catch(() => 0);
      await device.tap(page, spot);
      for (let i = 0; i < 20; i++) {
        const [origin, click] = await page.run('[performance.timeOrigin, window.__lab?.click()]').catch(() => [before]);
        if (origin !== before) return { t: now(), name: spot.name };
        if (click?.hit) return { t: click.t - skew, name: spot.name };
        if (click) break;
        await sleep(100);
      }
      missed++;
      note(`the press on "${spot.name}" did not arrive`);
    }
    await sleep(300);
  }
  throw new Error(`could not press ${pattern}${covered ? `, it is under "${covered}"` : ''}`);
}

// What the page says. A later version may use the second word of each pair.
const DIAL = /^(wallet connection|connection):/i;
const connected = event => (mode === 'tor' ? /^Tor connected( · wallet data delayed)?$/ : /^((Tor off · )?Direct connect(ion|ed)|Tor off · wallet data delayed)$/).test(event.connection);
const BUSY = /syncing|refreshing|reconnecting|checking|opening|connecting|closing|preparing|catching up|starting/i;
const PROBLEM = /can.t reach|out of date|saved balance|couldn.t|unavailable|failed|timed out|too long|hit a problem|is delayed|aren.t confirmed/i;
const atHome = event => Boolean(event.balance) && !/last known/.test(event.balance);
const isHome = event => atHome(event) && /\d/.test(event.balance);
const upToDate = event => isHome(event) && !PROBLEM.test(event.live) && (/up to date/i.test(event.live) || !BUSY.test(event.live) && /^No (payments|activity) yet/.test(event.activity));

async function launch() {
  page.drop();
  first = events.length;
  doc = seen = 0; paint = undefined;
  const from = now();
  await device.launch();
  return from;
}
async function again() { await device.end(); await sleep(3000); return launch(); }
async function paints(step, from) {
  for (let asked = false; !paint && now() < from + LIMIT * 1000;) {
    await pump();
    if (!paint && !asked && now() > from + 30_000) { asked = true; note(`${step}: no page after 30 s: ${trouble}; ${await device.why()}`); }
    if (!paint) await sleep(100);
  }
  record(step, 'the page paints', { from, to: paint && Math.max(paint, from), ...(!paint && { picture: await shot(`${step} paints`) }) });
}
/** Before a step that starts from a working app: give it a minute, then start it again. */
async function settle(step) {
  if (await waitFor(event => upToDate(event) && connected(event), now(), 60)) return;
  note(`${step}: started again first, because after 60 s the app said "${[state().connection, state().live].filter(Boolean).join(' · ')}"`);
  if (!await waitFor(event => upToDate(event) && connected(event), await again(), LIMIT)) note(`${step}: still not up to date after ${LIMIT} s`);
}

/** Pulls the page down until a refresh ends without a complaint, as a person would. A pull the page does not take is repeated and counted. */
async function refresh(step, item, from, { limit = LIMIT, fromRelease = false } = {}) {
  let pulls = 0, taken = 0, done;
  for (const until = from + limit * 1000; now() < until && !done;) {
    if (!await waitFor(isHome, now(), (until - now()) / 1000)) break;
    await device.ready(page);
    const spot = await page.run('window.__lab.spot()').catch(() => undefined), mark = now(), dragged = state().dragged;
    if (!spot) {
      if (await find(/^Close$/i, SHEET)) { note(`${step}: a sheet was open and is closed first`); await press(/^Close$/i, { root: SHEET }).catch(() => {}); }
      await sleep(1000);
      continue;
    }
    // With a mouse a pull selects the words under it, and the next one would drag them. One click takes the selection away. Step 4 shows what happens without it.
    if (platform === 'windows' && !fromRelease) await device.tap(page, spot);
    await device.pull(page, spot);
    pulls++;
    const began = await waitFor(event => event.pull, mark, (now() - mark) / 1000 + 2);
    if (!began) {
      if (state().dragged > dragged) note(`${step}: pull ${pulls} dragged the selected words and did not refresh`);
      if (platform === 'windows') await device.tap(page, spot);
      await sleep(1000);
      continue;
    }
    if (!taken) { taken = pulls; if (fromRelease) from = began.t; }
    const ended = await waitFor(event => !event.pull, began.t, (until - began.t) / 1000);
    if (!ended) break;
    done = await waitFor(event => !event.pull && isHome(event) && !PROBLEM.test(event.live), ended.t, 8);
    if (!done) await sleep(1000);
  }
  record(step, item, { from, to: done?.t, limit, pulls, taken, ...(!done && { words: (await look()).text }), picture: await shot(`${step} ${item}`) });
  return taken;
}

async function choose() {
  if (!state().choice) return undefined;
  const { t } = await press(mode === 'tor' ? /^Tor\b/ : /^Direct\b/);
  if (await find(/^(Continue|Next)$/i)) await press(/^(Continue|Next)$/i);
  return t;
}
const TABS = '[role=tablist]', SHEET = '[role=dialog]';
async function openReceive() {
  await press(/^Receive$/i, { root: 'nav[aria-label="Wallet navigation"]' });
  if (!await find(/^(Shielded|Private)\b/i, TABS)) await press(/^Other ways to receive/i, { limit: 5 }).catch(() => {});
}
/** Opens Receive and waits for the addresses. Soon after a start it opens on another address and stays there, so the Lightning tab is pressed. */
async function receive(step, from, { both, each } = {}) {
  let looked = now();
  await openReceive();
  if (both) {
    await press(/^(Shielded|Private)\b/i, { root: TABS });
    await reach(step, 'shielded address shows', event => event.shielded, from);
  }
  await press(/^(Unified|Lightning)\b/i, { root: TABS });
  await reach(step, 'Lightning address shows', event => event.lightning, from, { each: async () => {
    await each?.();
    if (now() - looked < 3000) return;
    looked = now();
    // The page can open the wallet again by itself, and the sheet is gone then.
    if (!atHome(state()) || await find(/^Close$/i, SHEET)) return;
    note(`${step}: ${seconds(now() - from)} s after the start the Receive sheet is gone, so it is opened again`);
    try { await openReceive(); await press(/^(Unified|Lightning)\b/i, { root: TABS }); } catch (error) { note(`${step}: ${error.message}`); }
  } });
  await shot(`${step} receive`);
  if (await find(/^Close$/i, SHEET)) await press(/^Close$/i, { root: SHEET });
}
/** The balance, and the addresses under Receive. Who waits in vain for the balance looks at them after half a minute all the same. */
async function opens(step, from, { both, each } = {}) {
  const early = await waitFor(isHome, from, 30, each);
  if (early) record(step, 'balance shows', { from, to: early.t });
  if (early || await waitFor(atHome, from, LIMIT, each)) await receive(step, from, { both, each });
  else for (const name of [...(both ? ['shielded'] : []), 'Lightning']) record(step, `${name} address shows`, { from });
  if (!early) await reach(step, 'balance shows', isHome, from, { each });
}

async function firstStart(step) {
  const from = await launch();
  await paints(step, from);
  await reach(step, 'start screen shows', event => event.create || event.choice, from);
  let cause = from;
  if (state().choice) cause = await choose();
  else if (mode === 'direct') {
    await press(DIAL);
    await press(/^Use Tor$/i);
    cause = (await press(/^Turn off Tor and reconnect$/i)).t;
  }
  await reach(step, 'a wallet can be created', event => event.create === 'ready' && (mode === 'tor' || /direct/i.test(event.connection)), cause);
  await reach(step, 'says connected', connected, cause);
  await shot(`${step} connected`);
}

async function newWallet(step) {
  const { t } = await press(/^Create (a )?(new )?wallet$/i, { limit: 60 });
  await opens(step, t, { both: true, each: choose });
  if (!await reach(step, 'up to date', upToDate, t)) await reconnect(step);
  await shot(`${step} home`);
}

// What the page itself offers once it has stopped trying.
const OFFER = /^(Unlock and reconnect|Reconnect|Reload wallet|Reload)$/i;
const offered = async () => (await look()).buttons.find(button => !button.off && !button.panel && OFFER.test(button.name))?.name;
/** Presses it after it stood there for ten seconds, three times at most, and keeps what was pressed. */
function helping(step) {
  const pressed = [];
  let offer, since = now(), looked = 0;
  return { pressed, each: async () => {
    if (now() - looked < 2000) return;
    looked = now();
    const name = await offered();
    if (name !== offer) { offer = name; since = now(); }
    if (!name || pressed.length > 2 || now() - since < 10_000) return;
    try { await press(OFFER); pressed.push(name); } catch (error) { note(`${step}: ${error.message}`); }
    since = now();
  } };
}
async function reconnect(step) {
  try {
    const RECONNECT = /^(Unlock and reconnect|Reconnect|Reload)\b/i;
    if (!await offered()) {
      await press(DIAL);
      await copied(step);
      // Copying closes the panel.
      if (!await find(RECONNECT)) await press(DIAL);
    }
    const { t } = await press(RECONNECT, { root: '[role=region]' });
    const { pressed, each } = helping(step);
    await reach(step, 'up to date after Reconnect', upToDate, t, { limit: 120, each });
    if (pressed.length) note(`${step}: after Reconnect the page also needed ${pressed.join(', ')}`);
    return true;
  } catch (error) { note(`${step}: ${error.message}`); return false; }
}
async function coldRestarts(step) {
  for (let turn = 1; turn <= 5; turn++) {
    const from = await again(), { pressed, each } = helping(step);
    await paints(step, from);
    await opens(step, from, { each });
    await reach(step, 'says connected', connected, from, { each });
    const fresh = await reach(step, 'up to date', upToDate, from, { each });
    if (!fresh && await reconnect(step)) pressed.push('Reconnect in the connection panel');
    record(step, 'came up without a press', { from, outcome: fresh && !pressed.length ? 'ok' : pressed.length ? `pressed ${pressed.join(', ')}` : 'never', picture: await shot(`${step} ${turn} end`) });
  }
}

async function pulls(step) {
  await settle(step);
  for (let turn = 1; turn <= 3; turn++) {
    const from = now(), taken = await refresh(step, 'done', from, { fromRelease: true });
    record(step, 'the first pull is taken', { from, outcome: taken === 1 ? 'ok' : taken ? `pull ${taken} was` : 'none was' });
    if (turn < 3) await watch(from + 30_000);
  }
}

async function away(step) {
  for (const [name, time, others] of [['60 s', 60], ['5 min', 300], ...(platform === 'android' ? [['60 s in other apps', 60, true]] : [])]) {
    await settle(step);
    const before = await device.alive();
    await device.away();
    // Android freezes an app soon after two others were in front of it, and not while only the home screen is.
    if (others) await device.others();
    await sleep(time * 1000);
    if (before !== await device.alive()) note(`${step} ${name}: the system ended the app meanwhile`);
    else note(`${step} ${name}: at the end the system had ${await device.frozen(before)}`);
    const from = now();
    if (before !== await device.alive()) { page.drop(); first = events.length; doc = seen = 0; }
    await device.back();
    await refresh(step, `${name}: a refresh completes`, from);
  }
}

async function networkGone(step) {
  for (const [name, time] of [['10 s', 10], ['60 s', 60], ['5 min', 300]]) {
    await settle(step);
    const gone = now();
    await device.network(false);
    if (time > 10) {
      await watch(gone + time * 400);
      const spot = await page.run('window.__lab.spot()').catch(() => undefined);
      if (spot) await device.pull(page, spot);
    }
    await watch(gone + time * 1000 - 5000);
    record(step, `${name}: while it is gone`, { from: gone, outcome: 'says', words: `${state().connection} · ${state().live || 'nothing else about it'}`, picture: await shot(`${step} ${name} gone`) });
    await watch(gone + time * 1000);
    const from = now();
    await device.network(true);
    const online = (async () => { while (now() < from + 60_000) { if (await device.online().catch(() => false)) return seconds(now() - from); await sleep(500); } })();
    await refresh(step, `${name}: a refresh completes`, from);
    note(`${step} ${name}: the network was away ${seconds(from - gone)} s, the system had it again ${await online} s after it was switched on`);
  }
}

async function networkChange(step) {
  const help = await device.mobile();
  note(`${step}: ${help ? `for mobile data it took ${help}` : 'no mobile data'}; the phone has ${(await device.networks()).join(', ')}`);
  if (!help) return void record(step, 'a refresh completes', { from: now(), outcome: 'not started, this phone has no mobile data' });
  await settle(step);
  const from = now();
  await device.wifi(false);
  await refresh(step, 'a refresh completes', from);
  note(`${step}: ${await device.shell('dumpsys connectivity | grep -m1 "Active default network"')}; ${await device.shell('ip route get 1.1.1.1 | head -1').catch(error => error.output)}`);
  await device.wifi(true);
  await sleep(15_000);
}

/** What was copied, read by pasting it into a field of the lab's own. */
async function pasted() {
  await page.run(`(() => { const field = document.createElement('textarea'); field.id = 'lab-paste'; field.inputMode = 'none'; (document.activeElement?.closest('dialog,[role=dialog],[role=region]') ?? document.body).append(field); field.focus(); })()`);
  await page.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'v', code: 'KeyV', modifiers: 2, windowsVirtualKeyCode: 86, commands: ['paste'] });
  await sleep(1000);
  return page.run(`(() => { const field = document.getElementById('lab-paste'); field.remove(); return window.__lab.mask(field.value); })()`);
}

/** A later version can copy what its connections did. The text stays with the results under the number of the picture taken with it. */
async function copied(step) {
  await sleep(500);
  if (!await find(/^Copy diagnostics\b/i)) return note(`${step}: this version has no "Copy diagnostics"`);
  const { t } = await press(/^Copy diagnostics\b/i);
  await sleep(1500);
  const picture = await shot(`${step} copied`), text = await pasted();
  writeFileSync(join(out, `diagnostics-${pictures}.txt`), text);
  record(step, 'Copy diagnostics gives a text', { from: t, outcome: text.trim() ? 'ok' : 'nothing', picture });
}
async function diagnostics(step) {
  if (!await find(DIAL)) await settle(step);
  await press(DIAL);
  await copied(step);
}

const ASKED = 'connectivitycheck.gstatic.com';
/** What the phone's line costs: a new connection with its first answer, then each further answer on the same connection. */
async function answerTime(name) {
  const [address] = await resolve4(ASKED), took = [];
  for (let i = 0; i < 4; i++) {
    const asked = now(), said = await device.shell(`printf 'HEAD /generate_204 HTTP/1.0\\r\\nHost: ${ASKED}\\r\\n\\r\\n' | nc -w 9 ${address} 80 | head -1`).catch(error => error.message);
    took.push(/204/.test(said) ? now() - asked : `none after ${now() - asked}`);
  }
  const times = (await device.shell(`cd /data/local/tmp; rm -f asked; { for i in 1 2 3 4 5 6; do date +%s%N >> asked; printf 'HEAD /generate_204 HTTP/1.1\\r\\nHost: ${ASKED}\\r\\n\\r\\n'; sleep 1.2; done; } | nc -w 9 ${address} 80 | while read -r line; do case "$line" in HTTP*) date +%s%N;; esac; done; echo; cat asked`).catch(() => '\n\n')).split(/\n\s*\n/).map(part => part.split('\n').filter(Boolean).map(Number));
  const near = (await device.shell('ping -c 6 -i 0.3 10.0.2.2 | tail -1').catch(() => '')).replace(/^.*= /, '');
  note(`${name}: a new connection with its answer ${took.join(', ')} ms; answers on one that stands ${(times[0] ?? []).map((told, i) => Math.round((told - times[1]?.[i]) / 1e6)).join(', ')} ms; ping to the router ${near || 'none'}`);
}

/** Not on the page: how long Tor allows a circuit, as it saved it, and the round trips of the phone's open connections. */
async function torTime(name) {
  const saved = JSON.parse(await device.learned() || '{}'), count = (saved.histogram ?? []).reduce((sum, [, n]) => sum + n, 0);
  note(`${name}: Tor allows a circuit ${saved.current_timeout ?? 'an unknown number of'} ms after ${count} of them; round trips ${(await device.trips()).join(', ')} ms`);
}

/** The start on a line on which every round trip takes 600 ms longer. */
async function slowLine(step) {
  await settle(step);
  await torTime(`${step}, before`);
  await answerTime(`${step}, before`);
  await device.delay(600);
  await answerTime(`${step}, with the delay`);
  const from = await again();
  await paints(step, from);
  await reach(step, 'says connected', connected, from, { limit: SLOW_LIMIT });
  await reach(step, 'balance shows', isHome, from, { limit: SLOW_LIMIT });
  const fresh = await reach(step, 'up to date', upToDate, from, { limit: SLOW_LIMIT });
  await torTime(`${step}, after`);
  await shot(`${step} end`);
  if (!fresh) await reconnect(step);
  await device.delay(0);
}

/** How fast the phone's two networks are. */
async function lineCheck(step) {
  if (platform !== 'android') return;
  note(`the phone has ${(await device.networks()).join(', ')}`);
  await answerTime('Wi-Fi');
  note(`for mobile data it took ${await device.mobile() ?? 'more than the lab can do'}; the phone has ${(await device.networks()).join(', ')}`);
  await device.wifi(false); await sleep(8000);
  await answerTime('mobile data');
  await device.wifi(true); await sleep(12_000);
  await answerTime('Wi-Fi again');
}

const STEPS = [
  ['line-check', '0 line check', lineCheck],
  ['first-start', '1 first start', firstStart],
  ['new-wallet', '2 new wallet', newWallet],
  ['cold-restart', '3 cold restart', coldRestarts],
  ['pull', '4 pull to refresh', pulls],
  ['away', '5 away', away],
  ['network-gone', '6 network gone', networkGone],
  ['network-change', '7 Wi-Fi to mobile data', networkChange],
  ['slow-line', '8 slower line', slowLine],
  ['diagnostics', '10 Copy diagnostics', diagnostics],
];
const plan = STEPS.filter(([id]) => only === 'all' ? id !== 'line-check' && (mode === 'tor' || /start|wallet|diagnostics/.test(id)) && (platform === 'android' || !/^(network-change|slow-line)$/.test(id)) : only.split(',').includes(id) && (platform === 'android' || id !== 'slow-line'));

await device.prepare();
let home = false;
for (const [id, step, run] of plan) {
  console.log(`== ${step}`);
  if (loadavg()[0]) note(`${step}: load of the machine ${loadavg().map(value => value.toFixed(1)).join(', ')}`);
  if (/restart|pull|away|network|slow/.test(id) && !home) { record(step, 'the step', { from: now(), outcome: 'not started, there is no wallet' }); continue; }
  try { await run(step); } catch (error) {
    record(step, 'the lab', { from: now(), outcome: `stopped: ${error.message}`, words: (await look()).text, picture: await shot(`${step} stopped`) });
  }
  home ||= events.some(atHome);
}
const crashes = await device.crashes();
if (crashes) writeFileSync(join(out, 'crashes.txt'), crashes);
note(`the page stood still for more than a second ${stalls.length} times, ${seconds(stalls.reduce((sum, item) => sum + item.ms, 0))} s in all`);
save(new Date().toISOString());
page.drop();
process.exit(rows.some(row => row.seconds !== null) ? 0 : 1);
