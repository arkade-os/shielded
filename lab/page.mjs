// Runs inside the app's page. It only reads: what a person sees, and when each change of it happened.
export function inPage() {
  if (window.__lab) return;
  const clean = text => (text ?? '').replace(/\s+/g, ' ').trim();
  const all = (selector, root = document) => [...root.querySelectorAll(selector)];
  const shown = el => !el.closest('[hidden],[aria-hidden="true"]');
  const label = el => clean(el.getAttribute('aria-label') || el.innerText);
  const off = el => el.disabled || el.getAttribute('aria-disabled') === 'true';
  const PRESSABLE = 'button,[role=button],[role=tab],[role=switch],[role=radio],[role=option],[role=menuitem],summary,label,a';

  // Twelve or more plain short words in a row are a recovery phrase as far as the lab is concerned. The small words of a sentence are in no phrase, so they end a row.
  const phrase = /(?:(?:\d{1,2}[.)]?\s+)?\b(?!(?:the|and|for|with|from|its|are|not|has|your)\b)[a-z]{3,8}\b[\s,]*){12,}/g;
  const mask = text => text.replace(phrase, '[words hidden] ')
    .replace(/\b[0-9a-f]{24,}\b/gi, '[hex]')
    .replace(/\b(shrol\d?|tark|ark|tb|bc|ln[a-z]+|nsec|npub|lnurl|[xt]prv|[xt]pub)1?[0-9a-z]{12,}(…[0-9a-z]+)?/gi, '$1…')
    .replace(/[\w.+-]+@(?=[\w-]+\.)/g, 'name@');
  const hasPhrase = () => { phrase.lastIndex = 0; return phrase.test(document.body?.innerText ?? ''); };

  const inView = el => {
    const box = el.getBoundingClientRect();
    return box.width && box.height && shown(el) && !el.closest('[inert]') && getComputedStyle(el).visibility !== 'hidden' ? box : undefined;
  };
  const balance = () => {
    // A later version can write the time of a saved balance behind the name of it.
    const name = all('small,span,p,h1,h2,h3,dt,div,b,strong').find(el => !el.childElementCount && /^(your |last known )?private balance(, .*)?$/i.test(clean(el.textContent)) && shown(el)), title = clean(name?.textContent);
    for (let box = name?.parentElement, up = 0; box && up < 4; box = box.parentElement, up++) {
      const words = clean(box.textContent), amount = words.slice(words.indexOf(title) + title.length).match(/^\D{0,40}?(\d[\d,.\u202f\u00a0 ]*)\s*sats?/i);
      if (amount) return `${/last known/i.test(title) ? 'last known ' : ''}${clean(amount[1])} sats`;
      if (/···|•••/.test(box.textContent)) return '···';
    }
    return '';
  };
  const written = (el, { x, y }) => {
    const words = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), range = document.createRange();
    while (words.nextNode()) {
      range.selectNodeContents(words.currentNode);
      if (clean(words.currentNode.data) && [...range.getClientRects()].some(box => x > box.left - 8 && x < box.right + 8 && y > box.top - 8 && y < box.bottom + 8)) return true;
    }
    return false;
  };
  const sheet = el => el.closest('dialog,[role=dialog]:not(.stock-page)');
  const said = list => mask([...new Set(list.map(el => clean(el.textContent)).filter(Boolean))].join(' | ')).slice(0, 600);
  const facts = () => {
    const dial = all('button[aria-label]').find(el => /^(wallet connection|connection):/i.test(el.getAttribute('aria-label')));
    // A closed sheet stays in the page, out of reach. What it says is not on the screen.
    const live = all('[role=status],[role=alert]').filter(el => shown(el) && !dial?.contains(el) && !sheet(el)?.closest('[inert]'));
    const create = all('button').find(el => /^create (a )?(new )?wallet$/i.test(clean(el.textContent)));
    const pull = document.querySelector('.wallet-pull-refresh');
    const texts = all('code,output,span,p,b,strong,div').filter(el => el.childElementCount < 4 && el.textContent.length < 400);
    return {
      connection: clean(dial?.getAttribute('aria-label').replace(/^[^:]+:/, '')),
      title: clean([...all('h1').find(shown)?.childNodes ?? []].map(node => node.textContent).join(' ')),
      balance: balance(),
      activity: clean(all('p').find(el => /^(No payments yet|No activity yet|Reading your activity|Activity (couldn|loads))/.test(clean(el.textContent)))?.textContent),
      create: create ? off(create) ? 'waiting' : 'ready' : '',
      choice: all('[role=radio],[role=option],label,button').filter(el => !dial?.contains(el) && /^(Private|Tor|Direct)\b/.test(clean(el.textContent)) && inView(el)).length > 1,
      pull: document.querySelector('.is-pull-refreshing') || /^syncing/i.test(pull && shown(pull) ? clean(pull.textContent) : '') ? 'syncing' : '',
      lightning: texts.some(el => /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(clean(el.textContent)) && inView(el)),
      shielded: texts.some(el => /^shrol\d?1[0-9a-z]+/.test(clean(el.textContent)) && inView(el)),
      live: said(live.filter(el => !sheet(el))),
      sheet: said(live.filter(sheet)),
      dragged,
      visible: document.visibilityState,
    };
  };

  const log = [];
  let last = '', count = 0, ran = -1e9, timer = 0, dragged = 0, click, probe;
  const read = () => {
    timer = 0; ran = performance.now();
    const next = facts(), text = JSON.stringify(next);
    if (text === last) return;
    last = text; log.push({ n: ++count, t: Date.now(), ...next });
    if (log.length > 600) log.splice(0, 300);
  };
  const changed = () => { if (performance.now() - ran > 50) { clearTimeout(timer); read(); } else timer ||= setTimeout(read, 50); };
  new MutationObserver(changed).observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'inert', 'open', 'aria-hidden', 'aria-label', 'aria-disabled', 'disabled', 'class', 'role'] });
  addEventListener('dragstart', () => { dragged++; changed(); }, true);
  document.addEventListener('visibilitychange', read);
  if (document.documentElement) read();

  window.__lab = {
    take(doc, n) {
      const mine = performance.timeOrigin, paint = performance.getEntriesByName('first-contentful-paint')[0];
      return { doc: mine, paint: paint && mine + paint.startTime, events: log.filter(event => event.n > (doc === mine ? n : 0)) };
    },
    look: () => ({
      text: mask(clean(document.body?.innerText)).slice(0, 2500), visible: document.visibilityState, size: [innerWidth, innerHeight, devicePixelRatio], engine: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0],
      buttons: all(PRESSABLE).filter(inView).map(el => ({ name: mask(label(el)).slice(0, 80), off: off(el), panel: !!el.closest('[role=region],[role=dialog]') })),
    }),
    hasPhrase, mask,
    // Where a finger would press the first enabled control with this name. The next click the page receives is remembered.
    find(source, flags, root) {
      const name = new RegExp(source, flags), scope = root ? document.querySelector(root) : document;
      const el = scope && all(PRESSABLE, scope).find(item => name.test(label(item)) && !off(item) && inView(item));
      if (!el) return undefined;
      const inside = box => box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth;
      if (!inside(el.getBoundingClientRect())) el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const box = el.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2, top = document.elementFromPoint(x, y);
      click = undefined;
      addEventListener('click', event => { click = { t: Date.now(), hit: el.contains(event.target) || event.target?.contains?.(el) }; }, { capture: true, once: true });
      return { x, y, name: mask(label(el)), covered: top && !el.contains(top) && !top.contains(el) ? `${top.tagName} ${top.getAttribute('class') ?? ''}`.slice(0, 80) : undefined };
    },
    click: () => click,
    // The next touch lands here and goes no further: it only tells where the page sits on the screen.
    listen() {
      const names = ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'mousedown', 'mouseup', 'click'];
      const swallow = event => { if (event.type === 'pointerdown') probe = { x: event.clientX, y: event.clientY, dpr: devicePixelRatio }; event.stopImmediatePropagation(); if (event.cancelable) event.preventDefault(); };
      probe = undefined;
      for (const type of names) addEventListener(type, swallow, { capture: true, passive: false });
      setTimeout(() => { for (const type of names) removeEventListener(type, swallow, { capture: true }); }, 4000);
    },
    heard: () => probe,
    // A place on the page itself where a pull can begin, on request one without words under it.
    spot(empty) {
      scrollTo(0, 0);
      const taken = 'input,textarea,select,a,button,summary,nav,[role=button],[role=tab],[role=textbox],[role=slider],[role=dialog]:not(.stock-page),.stock-panel-head,.stock-backdrop,[data-pull-refresh-ignore]';
      for (let y = .16; y < .62; y += .03) for (const x of [.5, .2, .8]) {
        const at = { x: innerWidth * x, y: innerHeight * y }, el = document.elementFromPoint(at.x, at.y);
        if (el && el !== document.documentElement && !el.closest(taken) && !(empty && written(el, at))) return at;
      }
      return undefined;
    },
  };
}
