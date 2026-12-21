  // ── shared by every page that is also a widget (cli/surface.js, put here when the page is rendered) ──
  // The door (a desktop left behind, seen as a Mission Control thumbnail): the halftone that much closer.
  const LAS_DOOR_ZOOM = 9;
  const lasMake = (tag, props = {}) => Object.assign(document.createElement(tag), props);
  // One page for every size of window: its name goes in html[data-size] and surface.css does the rest.
  const lasSize = (w, h) => w <= 140 && h <= 140 ? 'icon' : h < 130 ? 'title' : h < 280 ? 'notice' : h < 480 && w <= 600 ? 'glance' : 'page';
  // One opacity per named size (the double-click round, widget-electron/surfaces.js SIZES), chosen in the wheel; any
  // size in between gets the one interpolated between its two neighbours, by area (on a log scale: an icon and a
  // title differ as much as a page and the whole screen).
  const LAS_SIZES = [['icon', 72, 72], ['title', 300, 84], ['notice', 340, 190], ['glance', 360, 420], ['page', 440, 680]];
  const lasOpacities = (p = {}) => { const mid = Number.isFinite(p.opacity) ? p.opacity : .72;
    return { icon: 1, title: 1, notice: mid, glance: mid, page: mid, full: 1, ...(p.opacities || {}) }; };
  const lasOpacity = (w, h, W, H, p) => {
    const o = lasOpacities(p), at = [...LAS_SIZES.map(([id, sw, sh]) => [Math.log(sw * sh), o[id]]), [Math.log(Math.max(W * H, 440 * 680 * 2)), o.full]];
    const x = Math.log(Math.max(1, w * h));
    if (x <= at[0][0]) return at[0][1];
    for (let i = 1; i < at.length; i++) if (x <= at[i][0]) { const [a, va] = at[i - 1], [b, vb] = at[i]; return va + (vb - va) * (x - a) / (b - a); }
    return at[at.length - 1][1];
  };
  // Black or white, whichever reads on `hex` (cli/commands/page.py on_color): a color changed live repaints at once.
  const lasOnColor = hex => { const [r, g, b] = [1, 3, 5].map(i => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; });
    const l = .2126 * r + .7152 * g + .0722 * b; return (l + .05) / .05 >= 1.05 / (l + .05) ? '#000000' : '#ffffff'; };
  // The dock's top row, the window's own little title bar (the same on every page): the house on the left, when
  // there is a level above; the rest of the row carries the window (nothing drawn: the empty band is the grip); the
  // size button and the ✕ on the right. In a browser tab there is no window to carry, size or close: the row is
  // only there for the house. `up(go, label)`: the house goes one level up (a function or an address), or goes away.
  const lasBar = ({ es, shell, dock }) => {
    const root = document.documentElement, svg = d => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
    const bar = dock.insertBefore(lasMake('div', { className: 'bar' }), dock.firstChild);
    const knob = (cls, label, d, act) => { const b = bar.appendChild(lasMake('button', { type: 'button', className: cls, title: label, innerHTML: svg(d), onclick: act })); b.setAttribute('aria-label', label); return b; };
    let go = null;
    const house = knob('up', '', '<path d="M3.5 11.5L12 4l8.5 7.5"/><path d="M6 10v10h12V10"/><path d="M10 20v-5h4v5"/>', () => { if (typeof go === 'function') go(); else if (go) location.href = go; });
    // The conversation, always, right after the house (or first): everyone in this page's scope talking, in time
    // (cli/panel.js opens it on this event: the bar knows nothing of the panel)
    knob('talk', es ? 'La conversación: todos los de acá, en el tiempo' : 'The conversation: everyone here, in time',
      '<path d="M4 5h11v8H9l-4 3v-3H4z"/><path d="M15 9h5v8h-1v3l-4-3h-5v-1"/>', () => document.dispatchEvent(new CustomEvent('las:talk')));
    bar.appendChild(lasMake('span', { className: 'drag', title: shell ? (es ? 'Arrastrá para mover · contra un borde: media pantalla; contra una esquina: un cuarto' : 'Drag to move · against an edge: half the screen; into a corner: a quarter') : '' }));
    if (shell) {
      // Size: a tap goes to the next size (like a double-click); held and dragged it is a dial, from the icon to the whole
      // screen, live, with the window staying under the hand (right or down: bigger). Let go wide, it settles into
      // the whole screen or a half, so its corners are where they always are (widget-electron/surfaces.js dialSettle).
      const sizer = knob('size', es ? 'Tamaño: tocá para el siguiente, o mantené y arrastrá para achicar o agrandar' : 'Size: tap for the next one, or hold and drag to shrink or grow', '<path d="M4 9V4h5M20 15v5h-5M4 4l6 6M20 20l-6-6"/>', null);
      sizer.style.touchAction = 'none';
      const NAMES = es ? ['Ícono', 'Título', 'Novedad', 'Vistazo', 'Página', 'Pantalla'] : ['Icon', 'Title', 'News', 'Glance', 'Page', 'Screen'];
      const dial = document.body.appendChild(lasMake('div', { className: 'dial', hidden: true }));
      dial.append(...NAMES.map(n => lasMake('span', { textContent: n })), lasMake('i'));
      sizer.addEventListener('pointerdown', e => {
        if (e.button) return;
        e.preventDefault(); sizer.setPointerCapture(e.pointerId);
        const x0 = e.screenX, y0 = e.screenY, mid = () => { const r = sizer.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
        let s0 = null, s = null, dialing = false;
        // after each new size has been laid out, say where the button landed: the window moves so it stays put
        const landed = () => { if (dialing) requestAnimationFrame(() => shell.dialAt(...mid())); };
        const move = ev => {
          if (!dialing && Math.abs(ev.screenX - x0) + Math.abs(ev.screenY - y0) < 5) return;
          if (!dialing) { dialing = true; addEventListener('resize', landed); shell.dialStart(...mid()).then(v => { s0 = v; }); }
          if (s0 == null) return;
          s = Math.max(0, Math.min(1, s0 + (ev.screenX - x0 + ev.screenY - y0) / 420));
          dial.style.top = dock.getBoundingClientRect().bottom + 10 + 'px'; dial.hidden = false;
          dial.style.setProperty('--at', s);
          shell.dial(s);
        };
        const up = ev => {
          sizer.removeEventListener('pointermove', move); sizer.removeEventListener('pointerup', up); sizer.removeEventListener('pointercancel', up);
          dial.hidden = true; removeEventListener('resize', landed);
          if (dialing) shell.dialEnd(s ?? s0 ?? 0);
          else if (ev.type === 'pointerup') {
            // a tap: the next size, grown down and to the left, the button kept under the hand
            const once = () => { removeEventListener('resize', once); requestAnimationFrame(() => shell.dialAt(...mid())); };
            addEventListener('resize', once); setTimeout(() => removeEventListener('resize', once), 900);
            shell.next(root.dataset.size, ...mid());
          }
        };
        sizer.addEventListener('pointermove', move); sizer.addEventListener('pointerup', up); sizer.addEventListener('pointercancel', up);
      });
      knob('x', es ? 'Cerrar' : 'Close', '<path d="M6 6l12 12M18 6L6 18"/>', () => shell.close());
    }
    const show = () => { house.hidden = !go; };
    show();
    return { up: (to, label) => { go = to || null; house.title = label || ''; house.setAttribute('aria-label', house.title); show(); } };
  };
  // The name at the small sizes and on the door, as big as the window takes. False on a whole page: it fits its own.
  const lasFitSmall = (head, cover, shell) => {
    const root = document.documentElement, size = root.dataset.size, door = 'door' in root.dataset;
    if (size === 'page' && !door) return false;
    head.style.fontSize = '100px'; head.style.width = 'max-content';
    const left = parseFloat(getComputedStyle(head).paddingLeft), text = head.offsetWidth - left * 2;
    head.style.width = '';
    // One size per size of window, the same for every agent; a name too long for the width shrinks to fit it. As a
    // window the dock floats over the name and comes only with the hand, so the name never makes room for it; in a
    // browser tab (no shell) the dock is always there and the name stops short of it.
    const dock = document.querySelector('.dock');
    const room = cover.clientWidth - left - (door || shell ? left : dock && getComputedStyle(dock).display !== 'none' ? dock.offsetWidth + 22 : 62);
    const standard = door ? innerHeight * .4 : { icon: 0, title: 40, notice: 46, glance: 52 }[size] ?? 52;
    head.style.fontSize = Math.max(0, Math.min(100 * room / text, standard, innerHeight * .7)) + 'px';
    return true;
  };
  // The page as a desktop widget (`shell`: widget-electron/surface-preload.js): transparency, the door, carrying and
  // sizing the window, and the wheel and the speaker in the dock, where a browser tab has the language.
  const lasSurface = ({ es, shell, cover, layout, dock, carry, muteLabel, recolor }) => {
    const root = document.documentElement;
    root.dataset.shell = '';
    // See-through only at the sizes in between: tiny it must be found at a glance, and from half the screen on it is
    // what you are reading. An agent opened inside the LAS page (its frame) keeps the criterion of the window it is in.
    let wanted = {};
    const solid = p => {
      if (p && (p.opacity != null || p.opacities)) wanted = p;
      // An agent's own page takes its new color at once (the file catches up behind it: the backend rewrites its head).
      if (recolor && /^#[0-9a-f]{6}$/i.test(p?.color || '')) { root.style.setProperty('--agent', p.color); root.style.setProperty('--on-agent', lasOnColor(p.color)); }
      // The door and the panel are not sizes: the door is seen from afar (solid), the panel is read (its own sheet).
      const value = 'door' in root.dataset ? '100%' : Math.round(lasOpacity(innerWidth, innerHeight, screen.availWidth, screen.availHeight, wanted) * 100) + '%';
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
    shell.onDoor(on => { door(on); solid(); }); shell.onPrefs(solid);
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
    // The dock carries the window wherever the page is scrolled: all of it but its buttons (lasBar's row included).
    carry += ', .dock';
    gesture(document.body, 'move', 'button, a, input, select, textarea, summary, .glance, .share-menu, .grip');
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

    // A new terminal in this agent's folder, one tap (Ghostty on a Mac, PowerShell in its color on Windows); held, or a
    // right-click: the terminals panel (cli/panel.js), with voice sessions and commands to copy.
    if (shell.terminal) {
      const term = dock.appendChild(lasMake('button', { type: 'button', className: 'term',
        title: es ? 'Una terminal nueva en su carpeta · mantené apretado: más formas' : 'A new terminal in its folder · hold: more ways',
        innerHTML: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="15"/><path d="M7 10l3 2.5L7 15M12.5 15.5H17"/></svg>' }));
      term.setAttribute('aria-label', term.title);
      let held = null, long = false;
      const more = () => document.dispatchEvent(new CustomEvent('las:run'));
      term.addEventListener('pointerdown', e => { if (e.button) return; long = false; held = setTimeout(() => { long = true; more(); }, 550); });
      for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) term.addEventListener(ev, () => clearTimeout(held));
      term.addEventListener('click', () => { if (long) return; term.classList.add('went'); setTimeout(() => term.classList.remove('went'), 900); shell.terminal(); });
      term.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); more(); });
    }
  };
