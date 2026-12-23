// Drives one app through a list of steps by its own page and records what the page says, and when.
//   node lab/drive.mjs <android|windows> <tor|direct> <repeat> <version> <folder with the app> <folder for the results> [steps]
import { resolve4 } from 'node:dns/promises';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { ASKED, pc, phone } from './devices.mjs';
import { inPage } from './page.mjs';

const [platform, mode, repeat, version, kept, out, only = 'all'] = process.argv.slice(2);
// A state counts as reached when it then lasts HOLD seconds: a notice about the state of the line can follow a good moment by up to twelve.
const LIMIT = 180, SLOW_LIMIT = 300, HOLD = 15;
const now = () => Date.now(), sleep = ms => new Promise(done => setTimeout(done, ms)), seconds = ms => Math.round(ms / 100) / 10;
const started = now(), rows = [], notes = [], events = [], stalls = [];
mkdirSync(out, { recursive: true });
const save = finished => writeFileSync(join(out, 'results.json'), JSON.stringify({ version, platform, mode, repeat: Number(repeat), started: new Date(started).toISOString(), finished, notes, rows }, null, 1));
const note = text => { notes.push({ at: seconds(now() - started), text }); console.log(`  (${text})`); save(); };
const device = (platform === 'android' ? phone : pc)(kept, note);

// The page, over its debugging port.
const source = `(${inPage})()`, waiting = new Map();
let socket, calls = 0, skew = 0, doc = 0, seen = 0, first = 0, paint, heard = 0, trouble = '', sensitive = false, pictures = 0, helped, wrote = false;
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
    // A busy page answers late, so the quickest of five answers tells how its clock differs.
    for (let i = 0, best = Infinity; i < 5; i++) {
      const asked = now(), there = await page.run('Date.now()'), took = now() - asked;
      if (took < best) { best = took; skew = there - asked - took / 2; }
    }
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
      const last = events.length > first ? state() : {};
      events.push({ t: t - skew, ...facts, since: !connected(facts) ? 0 : connected(last) ? last.since : t - skew });
      appendFileSync(join(out, 'timeline.jsonl'), `${JSON.stringify({ at: seconds(t - skew - started), ...facts })}\n`);
      if (!wrote && UP_TO_DATE.test(facts.live)) { wrote = true; note(`the page writes "Up to date" for the first time, beside "${facts.balance}" and "${facts.activity}"`); }
    }
    heard = asked;
  } catch (error) {
    trouble = error.message;
    if (/adb|not found|offline/.test(trouble) && !await device.there()) { note('the phone itself is gone, which is a fault of the lab and not of the app'); save('the phone ended'); process.exit(1); }
    if (/did not answer/.test(trouble)) stalls.push({ t: now() - 10_000, ms: 10_000 });
  }
}
const state = () => events[events.length - 1] ?? {};

/** The first moment from `from` on, and within `limit` seconds, at which the page passes `test` and then goes on passing `still` for `hold` seconds. */
async function waitFor(test, from, limit = LIMIT, { each, hold = 0, still = test } = {}) {
  const until = from + limit * 1000;
  let hit;
  for (let next = first; ;) {
    await pump();
    // What the page said before `from` tells nothing until it has been heard again.
    for (; heard >= from && next < events.length; next++) {
      const event = events[next];
      if (hit && event.t >= hit.t + hold * 1000) return hit;
      if (hit && !still(event)) hit = undefined;
      if (!hit && event.t <= until && (events[next + 1]?.t ?? Infinity) > from && test(event)) hit = { ...event, t: Math.max(from, event.t) };
    }
    if (hit && (!hold || heard >= hit.t + hold * 1000)) return hit;
    if (!hit && now() > until) return undefined;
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
  const said = during.map(event => [seconds(event.t - from), [event.connection, event.title, event.balance, event.live, event.sheet && `in the sheet: ${event.sheet}`, event.visible === 'hidden' && 'out of sight'].filter(Boolean).join(' · ')]).filter(([, text], index, list) => text !== list[index - 1]?.[1]);
  const stall = Math.max(0, ...stalls.filter(item => item.t >= from && item.t <= end).map(item => item.ms));
  const errors = [...new Set(during.flatMap(event => [event.connection, ...event.live.split(' | ')]).filter(text => PROBLEM.test(text)).map(text => text.slice(0, 160)))];
  const row = { step, item, start: new Date(from).toISOString(), end: new Date(end).toISOString(), seconds: to === undefined ? null : seconds(to - from), outcome: outcome ?? (to === undefined ? `not within ${limit} s` : 'ok'), ...(helped && { after: helped }), ...more, ...(errors.length && { errors }), ...(stall && { silent: seconds(stall) }), said: said.slice(-25) };
  rows.push(row); save();
  console.log(`${step} | ${item} | ${row.seconds ?? '-'} | ${row.outcome}${more.words ? ` | ${more.words.slice(0, 300)}` : ''}`);
  return row;
}
/** Waits `late` seconds beyond the limit, so that what comes just after it can be told from what never comes. It counts as missed all the same. */
async function reach(step, item, test, from, { limit = LIMIT, late = 0, ...how } = {}) {
  const hit = await waitFor(test, from, limit + late, how), over = hit && hit.t > from + limit * 1000;
  record(step, item, { from, to: over ? undefined : hit?.t, limit, ...(over && { outcome: `not within ${limit} s, but after ${seconds(hit.t - from)} s` }), ...((over || !hit) && { words: (await look()).text, picture: await shot(`${step} ${item}`) }) });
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
const UP_TO_DATE = /\bup to date\b/i;
const PROBLEM = /can.t reach|out of date|saved balance|couldn.t|unavailable|failed|timed out|too long|hit a problem|is delayed|aren.t confirmed/i;
const atHome = event => Boolean(event.balance) && !/last known/.test(event.balance);
const isHome = event => atHome(event) && /\d/.test(event.balance);
// An empty wallet has read everything when its list says so. The words "Up to date" alone are not believed.
const upToDate = event => isHome(event) && !PROBLEM.test(event.live) && !BUSY.test(event.live) && /^No (payments|activity) yet/.test(event.activity);
const linked = event => connected(event) && !/delayed/.test(event.connection);
const well = event => !event.pull && upToDate(event) && linked(event);
// While all is well the next check may be under way.
const staysWell = event => !event.pull && upToDate(event) && (linked(event) || /^Verifying private route$/.test(event.connection));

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
/** Before a step that starts from a working app: a check of the connection passes, and then nothing moves for HOLD seconds. A version whose checks do not show is believed after a quiet minute. */
async function settle(step) {
  const calm = async (from, limit) => await waitFor(event => well(event) && (mode === 'direct' || event.since > from), from, limit, { hold: HOLD, still: () => false })
    ?? (well(state()) && heard - state().t > 60_000);
  helped = undefined;
  await device.both();
  if (await calm(now(), 90)) return;
  note(`${step}: started again first, because after 90 s the app said "${[state().connection, state().activity, state().live].filter(Boolean).join(' · ')}"`);
  helped = 'a restart by the lab';
  if (!await calm(await again(), LIMIT)) note(`${step}: still not up to date after ${LIMIT} s`);
}

async function pull(step, count, { empty = false, click = platform === 'windows' } = {}) {
  await device.ready(page);
  const spot = await page.run(`window.__lab.spot(${empty})`).catch(() => undefined), mark = now(), dragged = state().dragged;
  if (!spot) {
    if (await find(/^Close$/i, SHEET)) { note(`${step}: a sheet was open and is closed first`); await press(/^Close$/i, { root: SHEET }).catch(() => {}); }
    return void await sleep(1000);
  }
  // With a mouse a pull selects the words under it, and the next one would drag them. A click takes the selection away. Step 4 shows what happens without it.
  if (click) await device.tap(page, spot);
  await device.pull(page, spot);
  const began = await waitFor(event => event.pull, mark, (now() - mark) / 1000 + 2);
  if (!began && state().dragged > dragged) note(`${step}: pull ${count} dragged the selected words and did not refresh`);
  if (!began) await sleep(1000);
  return began;
}

/** Pulls the page down until it takes it, and waits until all is well again. Without `from` the time starts with the strip. A notice that stands for ten seconds gets one more pull, as from a person. */
async function refresh(step, { name, from, empty } = {}) {
  await pump();
  const start = from ?? now(), until = start + LIMIT * 1000, item = text => name ? `${name}: ${text}` : text;
  const missed = async text => ({ words: (await look()).text, picture: await shot(`${step} ${item(text)}`) });
  let pulls = 0, began = from && state().pull ? { t: from } : undefined, since;
  const once = () => pull(step, ++pulls, { empty, click: platform === 'windows' && (Boolean(from) || pulls > 1) });
  if (began) note(`${step} ${name}: the strip of the earlier pull still shows`);
  else {
    while (!began && now() < until && await waitFor(isHome, now(), (until - now()) / 1000)) began = await once();
    if (from) record(step, item('the strip shows'), { from, to: began?.t, pulls, ...(!began && await missed('the strip shows')) });
  }
  const taken = pulls, cause = from ?? began?.t ?? start;
  const ended = began && await waitFor(event => !event.pull, began.t, (until - began.t) / 1000);
  record(step, item('the strip is gone'), { from: cause, to: ended?.t, pulls, ...(!ended && await missed('the strip is gone')) });
  since = now();
  const hit = ended && await waitFor(well, ended.t, (until - ended.t) / 1000, { hold: HOLD, still: staysWell, each: async () => {
    if (state().pull || !isHome(state()) || !PROBLEM.test(state().live)) since = now();
    else if (now() - since > 10_000) { await once(); since = now(); }
  } });
  record(step, item('up to date again'), { from: cause, to: hit?.t, pulls, ...(!hit && { words: (await look()).text }), picture: await shot(`${step} ${item('up to date again')}`) });
  return began && taken;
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
async function opens(step, from, { both, each, late } = {}) {
  const early = await waitFor(isHome, from, 30, { each });
  if (early) record(step, 'balance shows', { from, to: early.t });
  if (early || await waitFor(atHome, from, LIMIT, { each })) await receive(step, from, { both, each });
  else for (const name of [...(both ? ['shielded'] : []), 'Lightning']) record(step, `${name} address shows`, { from });
  if (!early) await reach(step, 'balance shows', isHome, from, { late, each });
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
  // The page itself reports a read of the pool that failed for good after about five minutes.
  await opens(step, t, { both: true, each: choose, late: 140 });
  if (!await reach(step, 'up to date', upToDate, t, { hold: HOLD })) await reconnect(step);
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
    await reach(step, 'up to date after Reconnect', upToDate, t, { limit: 120, hold: HOLD, each });
    if (pressed.length) note(`${step}: after Reconnect the page also needed ${pressed.join(', ')}`);
    return true;
  } catch (error) { note(`${step}: ${error.message}`); return false; }
}
async function coldRestarts(step) {
  for (let turn = 1; turn <= 5; turn++) {
    const from = await again(), { pressed, each } = helping(step);
    await paints(step, from);
    await opens(step, from, { each });
    await reach(step, 'a balance shows, saved or read', event => /\d/.test(event.balance), from, { each });
    await reach(step, 'says connected', connected, from, { each });
    const fresh = await reach(step, 'up to date', upToDate, from, { hold: HOLD, each });
    if (!fresh && await reconnect(step)) pressed.push('Reconnect in the connection panel');
    record(step, 'came up without a press', { from, outcome: fresh && !pressed.length ? 'ok' : pressed.length ? `pressed ${pressed.join(', ')}` : 'never', picture: await shot(`${step} ${turn} end`) });
  }
}

async function pulls(step) {
  await settle(step);
  for (const empty of platform === 'windows' ? [false, true] : [false]) {
    const where = empty ? ', from an empty place' : '';
    if (empty) {
      const spot = await page.run('window.__lab.spot(true)');
      if (!spot) return note(`${step}: the page has no empty place to pull from`);
      await device.tap(page, spot);
    }
    for (let turn = 1; turn <= 3; turn++) {
      const from = now(), taken = await refresh(step, { empty });
      record(step, `the first pull is taken${where}`, { from, outcome: taken === 1 ? 'ok' : taken ? `pull ${taken} was` : 'none was' });
      await watch(from + 30_000);
    }
  }
}

async function away(step) {
  for (const [name, time, others] of [['60 s', 60], ['5 min', 300], ...(platform === 'android' ? [['60 s in other apps', 60, true]] : [])]) {
    await settle(step);
    const before = await device.alive(), left = now();
    await device.away();
    // Android freezes an app soon after two others were in front of it, and not while only the home screen is.
    if (others) await device.others();
    const early = await device.placed(before);
    await sleep(time * 1000);
    const end = await device.placed(before);
    if (before !== await device.alive()) { note(`${step} ${name}: the system ended the app meanwhile`); page.drop(); first = events.length; doc = seen = 0; }
    const from = await device.back();
    await refresh(step, { name, from });
    record(step, `${name}: the app was out of sight`, { from: left, outcome: early.away && end.away ? 'ok' : 'it was not' });
    // The two clocks agree only to some tenths of a second.
    const during = events.filter(event => event.t > left - 1000 && event.t < from);
    record(step, `${name}: while it is away`, { from: left, to: from, outcome: 'says', words: `At the start ${early.words}, at the end ${end.words}. The page ${during.some(event => event.visible === 'hidden') ? 'was told' : 'was not told'} that nobody sees it, and began ${during.filter(event => /^Verifying/.test(event.connection)).length} checks of its connection` });
  }
}

async function networkGone(step) {
  for (const [name, time] of [['10 s', 10], ['60 s', 60], ['5 min', 300]]) {
    await settle(step);
    const gone = now();
    await device.network(false);
    // A network needs a moment to go.
    const early = sleep(3000).then(device.reaches);
    if (time > 10) {
      await watch(gone + time * 400);
      if (!await pull(step, 1)) note(`${step} ${name}: the page did not take the pull made without a network`);
    }
    await watch(gone + time * 1000 - 5000);
    const end = device.reaches();
    record(step, `${name}: while it is gone`, { from: gone, outcome: 'says', words: `${state().connection} · ${state().live || 'nothing else about it'}`, picture: await shot(`${step} ${name} gone`) });
    await watch(gone + time * 1000);
    const from = now();
    await device.network(true);
    const online = (async () => { while (now() < from + 60_000) { const asked = now(); if (await device.reaches()) return asked; await sleep(500); } })();
    await refresh(step, { name, from });
    const passed = [await early && 'the try after 3 s', await end && 'the try at the end'].filter(Boolean);
    record(step, `${name}: no program reached the network meanwhile`, { from: gone, outcome: passed.length ? `${passed.join(' and ')} got through` : 'ok' });
    record(step, `${name}: another program reaches the network again`, { from, to: await online, limit: 60 });
  }
}

async function networkChange(step) {
  let had = [];
  const two = () => ['WIFI', 'CELLULAR'].every(kind => had.some(line => line.startsWith(kind) && / reaches /.test(line)));
  for (let i = 0; i < 3 && !two(); i++) {
    await settle(step);
    had = await device.networks();
    note(`${step}: before the clock starts the phone has ${had.join(', ')}`);
  }
  if (!two()) return void record(step, 'the step', { from: now(), outcome: 'not started, the phone has only one network' });
  const from = now();
  await device.wifi(false);
  await refresh(step, { from });
  note(`${step}: ${await device.shell('dumpsys connectivity | grep -m1 "Active default network"')}; ${await device.shell('ip route get 1.1.1.1 | head -1').catch(error => error.output)}`);
  await device.wifi(true);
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
  await answerTime(`${step}, before`);
  // Read once the app has ended: this is what the next start finds.
  await device.end();
  await torTime(`${step}, before`);
  await device.delay(600);
  await answerTime(`${step}, with the delay`);
  const from = await launch(), patience = { limit: SLOW_LIMIT, late: 60 };
  await paints(step, from);
  await reach(step, 'says connected', connected, from, patience);
  await reach(step, 'balance shows', isHome, from, patience);
  const fresh = await reach(step, 'up to date', upToDate, from, { ...patience, hold: HOLD });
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
