// What a hand does to the machine: start and end the app, press, pull, put it away, take the network.
import { execFile, spawn } from 'node:child_process';
import { resolve4 } from 'node:dns/promises';
import { copyFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sleep = ms => new Promise(done => setTimeout(done, ms));
const sh = (file, args, options = {}) => new Promise((done, fail) => execFile(file, args, { timeout: 60_000, maxBuffer: 64 << 20, windowsHide: true, ...options },
  (error, stdout, stderr) => error ? fail(Object.assign(error, { output: `${stdout}${stderr}` })) : done(stdout)));
const PULL = 280;
export const ASKED = 'connectivitycheck.gstatic.com';

export function phone(kept, note) {
  const name = 'io.arkade.shielded', tool = join(process.env.ANDROID_HOME, 'platform-tools', 'adb');
  const raw = (args, options) => sh(tool, ['-s', 'emulator-5554', ...args], options);
  const shell = command => raw(['shell', command]).then(text => text.trim());
  let corner, activity, address;
  const front = () => shell('dumpsys window | grep mCurrentFocus | tail -1').catch(() => '');
  const window = line => line.replace(/^.*?\{\S+ \S+ /, '').replace(/\}.*$/, '');

  // The system can put its own window over the app. A person would answer it, so the lab does, and says so.
  const clear = async () => {
    let line = await front();
    // While one window follows another none has the focus, and reading the screen would take seconds.
    for (let i = 0; i < 15 && /=null/.test(line); i++) { await sleep(200); line = await front(); }
    if (line.includes(name) && !/Not Responding/i.test(line)) return;
    const view = await shell('uiautomator dump /sdcard/lab.xml > /dev/null; cat /sdcard/lab.xml').catch(() => '');
    note(`in front of the app: ${window(line)}: ${[...view.matchAll(/ text="([^"]+)"/g)].map(match => match[1]).join(' / ').slice(0, 200)}`);
    const button = ['Wait', 'Don’t allow', "Don't allow", 'Got it', 'OK'].map(text => view.match(new RegExp(` text="${text}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`))).find(Boolean);
    if (button) { const [left, top, right, bottom] = button.slice(1).map(Number); await shell(`input tap ${(left + right) >> 1} ${(top + bottom) >> 1}`); await sleep(1000); }
  };
  const calibrate = async page => {
    const [width, height] = (await shell('wm size')).match(/(\d+)x(\d+)\s*$/).slice(1).map(Number), x = width >> 1, y = Math.round(height * .45);
    for (let attempt = 0; attempt < 3 && !corner; attempt++) {
      await page.run('window.__lab.listen()');
      const until = Date.now() + 4300;
      await shell(`input tap ${x} ${y}`);
      while (Date.now() < until) {
        const heard = await page.run('window.__lab.heard()');
        if (heard) corner = { left: x - heard.x * heard.dpr, top: y - heard.y * heard.dpr, dpr: heard.dpr };
        await sleep(300);
      }
      if (!corner) await clear();
    }
    if (!corner) throw new Error('touches do not reach the page');
    note(`the page sits at ${Math.round(corner.left)}, ${Math.round(corner.top)} of ${width}x${height}, scale ${corner.dpr}`);
  };
  const place = ({ x, y }) => `${Math.round(x * corner.dpr + corner.left)} ${Math.round(y * corner.dpr + corner.top)}`;

  return {
    shell,
    async prepare() {
      // Only the lab's own shell becomes root, for the delay on the line. The app runs as it always does.
      for (let i = 0; i < 6 && await shell('id -u').catch(() => '') !== '0'; i++) { await raw(['root']).catch(() => {}); await sleep(3000); await raw(['wait-for-device']); }
      if (await shell('id -u') !== '0') note('the lab is not root, so it cannot slow the line down');
      await raw(['install', '-r', join(kept, 'app.apk')], { timeout: 300_000 });
      activity = (await shell(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${name}`)).split('\n').pop().trim();
      note(`Android ${await shell('getprop ro.build.version.release')}, WebView ${(await shell('dumpsys webviewupdate | grep -m1 "Current WebView package"')).replace(/^.*?:\s*/, '')}, ${await shell('uname -r')}`);
      [address] = await resolve4(ASKED);
      await this.both();
      note(`the phone has ${(await this.networks()).join(', ')}`);
    },
    launch: () => shell(`am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -f 0x10200000 -n ${activity}`),
    end: () => shell(`am force-stop ${name}`),
    alive: () => shell(`pidof ${name}`).catch(() => ''),
    there: () => raw(['get-state']).then(text => /device/.test(text), () => false),
    async port() {
      const pid = await shell(`pidof ${name}`);
      if (!(await shell('cat /proc/net/unix')).includes(`webview_devtools_remote_${pid}`)) throw new Error('the app has no page yet');
      await raw(['forward', 'tcp:9222', `localabstract:webview_devtools_remote_${pid}`]);
      return 9222;
    },
    /** Nothing lies over the app, and the lab knows where the page sits. Comes before a spot is looked up, because the page can move meanwhile. */
    async ready(page) { if (!corner) await calibrate(page); await clear(); },
    tap: (page, spot) => shell(`input tap ${place(spot)}`),
    pull: (page, spot) => shell(`input swipe ${place(spot)} ${place({ x: spot.x, y: spot.y + PULL })} 1000`),
    away: () => shell('input keyevent KEYCODE_HOME'),
    async back() { const from = Date.now(); await this.launch(); return from; },
    picture: () => raw(['exec-out', 'screencap', '-p'], { encoding: 'buffer' }),
    network: on => shell(`svc wifi ${on ? 'enable' : 'disable'}; svc data ${on ? 'enable' : 'disable'}`),
    wifi: on => shell(`svc wifi ${on ? 'enable' : 'disable'}`),
    reaches: async () => /204/.test(await shell(`printf 'HEAD /generate_204 HTTP/1.0\\r\\nHost: ${ASKED}\\r\\n\\r\\n' | nc -w 3 ${address} 80 | head -1`).catch(() => '')),
    networks: async () => (await shell('dumpsys connectivity | grep "NetworkAgentInfo{" || true')).split('\n').map(line => `${line.match(/Transports: ([\w|]+)/)?.[1] ?? line.slice(0, 200)}${/VALIDATED/.test(line) ? ' that reaches the internet' : ''}`),
    /** Waits until Wi-Fi and mobile data both reach the internet, as on a phone in the street. They do not always come up by themselves. */
    async both() {
      const up = async kind => { for (let i = 0; i < 20; i++) { if ((await this.networks()).some(line => line.startsWith(kind) && / reaches /.test(line))) return true; await sleep(1000); } return false; };
      const took = [];
      for (const [kind, help] of [['CELLULAR', 'svc data disable; sleep 2; svc data enable'], ['CELLULAR', 'cmd connectivity airplane-mode enable; sleep 5; cmd connectivity airplane-mode disable'], ['WIFI', 'svc wifi disable; sleep 2; svc wifi enable']]) if (!await up(kind)) { took.push(help); await shell(help); }
      const there = await up('CELLULAR') && await up('WIFI');
      if (took.length || !there) note(`for both networks it took: ${took.join(', then ')}${there ? '' : '. They are still not both there'}`);
    },
    async others() { for (const app of ['android.settings.SETTINGS', 'android.intent.action.DIAL']) { await shell(`am start -a ${app}`).catch(error => note(`${app} did not open: ${error.output}`)); await sleep(3000); } },
    async placed(pid) {
      const line = await front(), state = await shell(`cat /sys/fs/cgroup$(grep ^0:: /proc/${pid}/cgroup | cut -d: -f3)/cgroup.freeze`).catch(() => '');
      return { away: !line.includes(name), words: `${window(line)} was in front and the app ${{ 0: 'was running', 1: 'was frozen' }[state] ?? 'was in a state the lab cannot read'}` };
    },
    /** Every packet the phone sends leaves `extra` ms later, on Wi-Fi and on mobile data, so every round trip takes that much longer. */
    delay: extra => shell(['eth0', 'wlan0'].map(line => extra ? `tc qdisc replace dev ${line} root netem delay ${extra}ms limit 10000` : `tc qdisc del dev ${line} root`).join('; ')),
    // Not on the page: the round trip the system measures on every open connection of the phone, and the time Tor allows a circuit, as it saved it.
    trips: async () => [...(await shell('ss -tin state established')).matchAll(/\brtt:([\d.]+)/g)].map(match => Math.round(match[1])),
    learned: () => shell(`find /data/data/${name} -name circuit_timeouts.json -exec cat {} \\;`).catch(() => ''),
    // The head of each record says why, the system's own list says who ended a program and when. Frames past the first thirty say nothing more.
    async crashes() {
      const log = (...args) => raw(['logcat', '-d', '-v', 'time', ...args]).catch(error => error.message);
      const crash = (await log('-b', 'crash')).split('\n').filter(line => !/ #([3-9]\d) pc /.test(line)).join('\n').trim();
      const ends = (await log('-b', 'events', '-s', 'am_crash', 'am_proc_died', 'am_kill', 'am_anr')).split('\n').filter(line => line.includes(name) || line.includes('webview')).join('\n');
      const engine = (await log('-b', 'main,system', '-s', 'chromium', 'cr_AwBrowserTerminator', 'cr_ChildProcLH', 'EGL_emulation', 'libEGL', 'lowmemorykiller', 'RustStdoutStderr')).split('\n').filter(line => /FATAL|ERROR| [EF]\/|kill|panick/i.test(line)).slice(-200).join('\n');
      return `${crash.slice(0, 200_000)}\n\n== ended by the system\n${ends.slice(-20_000)}\n\n== the web engine\n${engine.slice(-40_000)}\n`;
    },
    async why() {
      return `process ${await this.alive() || 'none'}; pages ${(await shell('cat /proc/net/unix').catch(() => '')).match(/webview_devtools_remote_\d+/g) ?? 'none'}; in front ${window(await front())}`;
    },
  };
}

export function pc(kept, note) {
  const app = resolve(kept, 'app.exe'), probe = resolve(kept, 'probe.exe'), rule = 'NativeLab';
  let child, printed = '';
  const powershell = command => sh('powershell', ['-NoProfile', '-NonInteractive', '-Command', command]).then(text => text.trim());
  const window = what => sh('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('window.ps1', import.meta.url)), String(child.pid), what]).then(text => text.trim());
  // One name for the app's rule and the one of a copy of curl, so the copy tells what the rule does to a program.
  const firewall = async on => {
    if (on) return void await sh('netsh', ['advfirewall', 'firewall', 'delete', 'rule', `name=${rule}`]);
    for (const program of [app, probe]) await sh('netsh', ['advfirewall', 'firewall', 'add', 'rule', `name=${rule}`, 'dir=out', 'action=block', `program=${program}`, 'enable=yes', 'profile=any']);
  };
  const reaches = () => sh(probe, ['-s', '-o', 'NUL', '-m', '5', '-w', '%{http_code}', 'http://www.msftconnecttest.com/connecttest.txt']).then(code => code === '200', () => false);
  const running = () => child && child.exitCode === null && child.signalCode === null;

  return {
    powershell,
    async prepare() {
      note(`Windows ${await powershell('[Environment]::OSVersion.Version.ToString()')}`);
      // The runner's user is an administrator, and WebView2 takes no WEBVIEW2_* variable from an elevated program.
      await sh('reg', ['add', 'HKLM\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments', '/v', 'app.exe', '/t', 'REG_SZ', '/d', '--remote-debugging-port=9333', '/f']);
      copyFileSync('C:\\Windows\\System32\\curl.exe', probe);
      note(`firewall ${(await powershell('(Get-NetFirewallProfile | ForEach-Object { $_.Name + "=" + $_.Enabled }) -join " "'))}`);
      const before = await reaches(); await firewall(false);
      const during = await reaches(); await firewall(true);
      note(`a program reaches the network: ${before}; with the rule: ${during}; after it: ${await reaches()}`);
    },
    async launch() {
      child = spawn(app, [], { stdio: ['ignore', 'pipe', 'pipe'] });
      for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { printed = (printed + data).slice(-1500); });
      child.on('error', error => note(`the app did not start: ${error.message}`));
    },
    // The window is closed as a person closes it; only an app that stays is stopped by its number.
    async end() {
      if (!running()) return;
      await sh('taskkill', ['/PID', String(child.pid)]).catch(() => {});
      for (let i = 0; i < 40 && running(); i++) await sleep(250);
      if (running()) { note('the app did not end when its window was closed, so it was stopped'); await sh('taskkill', ['/PID', String(child.pid), '/T', '/F']).catch(() => {}); }
      for (let i = 0; i < 40; i++) { if (!await fetch('http://127.0.0.1:9333/json/version', { signal: AbortSignal.timeout(1000) }).then(() => true, () => false)) return; await sleep(250); }
    },
    alive: async () => running() ? String(child.pid) : '',
    there: async () => true,
    async port() { if (!running()) throw new Error('the app is not running'); return 9333; },
    ready: async () => {},
    async tap(page, { x, y }) {
      for (const [type, buttons] of [['mouseMoved', 0], ['mousePressed', 1], ['mouseReleased', 0]]) await page.call('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
    },
    async pull(page, { x, y }) {
      const mouse = (type, at) => page.call('Input.dispatchMouseEvent', { type, x, y: at, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: type === 'mouseMoved' ? 0 : 1 });
      await mouse('mousePressed', y);
      for (let i = 1; i <= 20; i++) { await mouse('mouseMoved', y + PULL * i / 20); await sleep(20); }
      await mouse('mouseReleased', y + PULL);
    },
    away: () => window('minimise'),
    // The command itself takes a second or two, which is not the app's.
    async back() { await window('restore'); return Date.now(); },
    picture: async page => Buffer.from((await page.call('Page.captureScreenshot', { format: 'png' }, 30_000)).data, 'base64'),
    network: firewall,
    both: async () => {},
    reaches,
    placed: async () => { const said = await window('ask'); return { away: said.startsWith('minimised'), words: `the window was ${said}` }; },
    learned: () => readFile(join(process.env.APPDATA, 'io.arkade.shielded', 'tor', 'state', 'state', 'circuit_timeouts.json'), 'utf8').catch(() => ''),
    crashes: async () => '',
    async why() {
      const views = await powershell(`Get-CimInstance Win32_Process -Filter "Name='app.exe' or Name='msedgewebview2.exe'" | ForEach-Object { "$($_.ProcessId)<$($_.ParentProcessId) $($_.CommandLine.Substring(0, [Math]::Min(700, $_.CommandLine.Length)))" }`).catch(error => error.message);
      const port = await powershell('(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object LocalPort -eq 9333 | Measure-Object).Count').catch(error => error.message);
      return `process ${await this.alive() || `ended with ${child?.exitCode ?? child?.signalCode}`}; listeners on the port ${port}; it printed "${printed.trim()}"; processes:\n${views}`;
    },
  };
}
