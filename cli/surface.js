  // ── shared by every page that is also a widget (cli/surface.js, put here when the page is rendered) ──
  const lasMake = (tag, props = {}) => Object.assign(document.createElement(tag), props);
  // One page for every size of window: its name goes in html[data-size] and surface.css does the rest.
  const lasSize = (w, h) => w <= 140 && h <= 140 ? 'icon' : h < 130 ? 'title' : h < 280 ? 'notice' : h < 480 && w <= 600 ? 'glance' : 'page';
  const lasSeeThrough = (w, h, W, H) => !['icon', 'title'].includes(lasSize(w, h)) && w * h < W * H * .45;
  // The name at the small sizes and on the door, as big as the window takes. False on a whole page: it fits its own.
  const lasFitSmall = (head, cover, shell) => {
    const root = document.documentElement, size = root.dataset.size, door = 'door' in root.dataset;
    if (size === 'page' && !door) return false;
    head.style.fontSize = '100px'; head.style.width = 'max-content';
    const left = parseFloat(getComputedStyle(head).paddingLeft), text = head.offsetWidth - left * 2;
    head.style.width = '';
    const room = cover.clientWidth - left - (door ? left : shell ? 94 : 62);
    head.style.fontSize = Math.min(100 * room / text, innerHeight * (door ? .4 : size === 'title' ? .7 : size === 'notice' ? .36 : .5)) + 'px';
    return true;
  };
  // The page as a desktop widget (`shell`: widget-electron/surface-preload.js): transparency, the door, carrying and
  // sizing the window, and the wheel and the speaker in the dock, where a browser tab has the language.
  const lasSurface = ({ es, shell, cover, layout, dock, carry, muteLabel }) => {
    const root = document.documentElement;
    root.dataset.shell = '';
    // See-through only at the sizes in between: tiny it must be found at a glance, and from half the screen on it is
    // what you are reading. An agent opened inside the LAS page (its frame) keeps the criterion of the window it is in.
    let wanted = .72;
    const solid = p => {
      if (p && p.opacity != null) wanted = p.opacity;
      const value = lasSeeThrough(innerWidth, innerHeight, screen.availWidth, screen.availHeight) ? Math.round(wanted * 100) + '%' : '100%';
      for (const r of [root, ...[...document.querySelectorAll('iframe.frame')].map(f => f.contentDocument?.documentElement)]) if (r) { r.dataset.shell = ''; r.style.setProperty('--solid', value); }
    };
    addEventListener('resize', () => solid());
    document.addEventListener('load', e => { if (e.target.matches?.('iframe.frame')) solid(); }, true);
    let at = 0;
    const door = on => {   // the reader comes back to the line they left
      if (on === 'door' in root.dataset) return;
      if (on) { at = scrollY; root.dataset.door = ''; } else delete root.dataset.door;
      layout();
      if (!on) { scrollTo({ top: at, behavior: 'instant' }); document.dispatchEvent(new CustomEvent('las:look')); }
    };
    shell.onDoor(door); shell.onPrefs(solid);
    shell.state().then(s => { solid(s); if (s) door(s.door); });
    // The cover and the cards' headers carry the window; the corner sizes it. Screen pixels: the page moves under the hand.
    const gesture = (el, kind, skip) => el.addEventListener('pointerdown', e => {
      if (e.button || e.ctrlKey || (skip && e.target.closest(skip))) return;
      const from = kind === 'resize' ? el : e.target.closest(carry);
      if (!from) return;
      from.setPointerCapture(e.pointerId);
      const x = e.screenX, y = e.screenY, tell = phase => ev => shell.gesture(phase, kind, ev.screenX - x, ev.screenY - y);
      const move = tell('move'), end = ev => { for (const [t, f] of on) from.removeEventListener(t, f); shell.gesture('end', kind, 0, 0); };
      const on = [['pointermove', move], ['pointerup', end], ['pointercancel', end]];
      for (const [t, f] of on) from.addEventListener(t, f);
      shell.gesture('start', kind, 0, 0);
    });
    // A strip along the top edge carries the window wherever the page is scrolled: the cover is gone by then.
    document.body.appendChild(lasMake('div', { className: 'handle', title: es ? 'Mover' : 'Move' }));
    carry += ', .handle';
    gesture(document.body, 'move', 'button, a, input, select, textarea, summary, .glance, .share-menu, .dock, .grip');
    gesture(document.body.appendChild(lasMake('div', { className: 'grip', title: es ? 'Tamaño' : 'Size' })), 'resize');
    cover.addEventListener('dblclick', e => { if (!e.target.closest('button, a, input, select, textarea, .glance')) shell.next(root.dataset.size); });
    addEventListener('contextmenu', e => { if ('panel' in root.dataset) return; e.preventDefault(); shell.menu(es); });

    const set = dock.appendChild(lasMake('div', { className: 'set' }));
    const mute = set.appendChild(lasMake('button', { type: 'button', className: 'mute',
      innerHTML: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5v5h3.5L12 18.500V5.500L7.500 9.500z"/><path class="on" d="M15.500 9a4.200 4.200 0 0 1 0 6M18 6.500a8 8 0 0 1 0 11"/><path class="off" d="M16 9.500l5 5M21 9.500l-5 5"/></svg>' }));
    const heard = p => { if (!p || p.mute == null) return; mute.setAttribute('aria-pressed', String(!!p.mute)); mute.title = p.mute ? (es ? 'En silencio: tocá para que hable' : 'Muted: press to let it speak') : (muteLabel || (es ? 'Silenciar a este agente' : 'Mute this agent')); mute.setAttribute('aria-label', mute.title); };
    heard({ mute: false });
    mute.addEventListener('click', () => { const on = mute.getAttribute('aria-pressed') !== 'true'; heard({ mute: on }); shell.mute(on); });
    shell.onPrefs(heard); shell.state().then(heard);
  };
