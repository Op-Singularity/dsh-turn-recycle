window.__ModuleLoader__.load({
  id: "@opsingularity/dsh-turn-recycle",
  factory: () => {
    var module = { exports: {} };
    var exports = module.exports;
    const API = '/api/dsh-turn-recycle';
    const VERSION = '2.2.3';

    // sid -> Set<宿主轮号>
    const hiddenBySession = new Map();
    let currentSession = '';
    let lastHiddenFetch = 0;
    let styleEl = null, modal = null, binBtn = null, binPanel = null;
    let scanTimer = null, scanPending = 0, lastScanAt = 0, lastDiag = 0;

    const CSS = [
      '.dml-mask{position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.42);display:flex;align-items:center;justify-content:center;font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}',
      '.dml-card{width:430px;max-width:calc(100vw - 40px);border-radius:14px;background:var(--surface,#1e1e24);color:var(--fg,#eee);border:1px solid rgba(255,255,255,.14);box-shadow:0 24px 60px rgba(0,0,0,.5);overflow:hidden}',
      '.dml-card h3{margin:0;padding:16px 18px 6px;font-size:15px;font-weight:600}',
      '.dml-card p{margin:0;padding:0 18px 8px;font-size:13px;opacity:.82}',
      '.dml-opt{display:flex;gap:8px;align-items:flex-start;padding:4px 18px 0;font-size:13px;opacity:.9}',
      '.dml-opt input{margin-top:3px}',
      '.dml-acts{display:flex;justify-content:flex-end;gap:8px;padding:14px 18px 16px}',
      '.dml-b{padding:7px 14px;border-radius:9px;border:1px solid rgba(255,255,255,.18);background:transparent;color:inherit;cursor:pointer;font-size:13px}',
      '.dml-b:hover{background:rgba(255,255,255,.1)}',
      '.dml-b.danger{background:#c0392b;border-color:#c0392b;color:#fff}',
      '.dml-b.danger:hover{background:#d0453a}',
      '.dml-toast{position:fixed;z-index:2147483001;left:50%;bottom:36px;transform:translateX(-50%);padding:9px 14px;border-radius:9px;background:rgba(20,20,24,.94);color:#fff;font:13px system-ui;border:1px solid rgba(255,255,255,.14)}',
      '.dml-bin{position:fixed;right:18px;bottom:18px;z-index:2147481900;width:34px;height:34px;border-radius:50%;border:1px solid rgba(255,255,255,.18);background:rgba(30,30,36,.9);color:#d8d8de;cursor:pointer;font-size:15px}',
      '.dml-panel{position:fixed;right:18px;bottom:60px;z-index:2147481901;width:430px;max-height:60vh;display:flex;flex-direction:column;border-radius:12px;background:var(--surface,#1b1b21);color:var(--fg,#eee);border:1px solid rgba(255,255,255,.16);box-shadow:0 18px 50px rgba(0,0,0,.5);font:13px/1.5 system-ui;overflow:hidden}',
      '.dml-ph{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.12);font-weight:600}',
      '.dml-pb{overflow:auto;padding:8px}',
      '.dml-row{display:flex;gap:8px;align-items:center;padding:7px 8px;border-radius:8px}',
      '.dml-row:hover{background:rgba(255,255,255,.07)}',
      '.dml-row span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.9}',
    ].join('\n');

    const style = () => { if (styleEl) return; styleEl = document.createElement('style'); styleEl.textContent = CSS; document.head.appendChild(styleEl); };
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    async function api(p, init) {
      const r = await fetch(API + p, Object.assign({ headers: { 'content-type': 'application/json' } }, init || {}));
      try { return await r.json(); } catch { return { ok: false }; }
    }
    function toast(msg) {
      const d = document.createElement('div'); d.className = 'dml-toast'; d.textContent = msg;
      document.body.appendChild(d); setTimeout(() => d.remove(), 3200);
    }
    // 自诊断：不依赖 DevTools，把浏览器侧看到的东西发回本地插件路由
    function diag(event, extra) {
      try {
        const body = JSON.stringify(Object.assign({ event, v: VERSION, href: location.href, title: document.title }, extra || {}));
        fetch(API + '/diag', { method: 'POST', headers: { 'content-type': 'application/json' }, body, keepalive: true }).catch(() => {});
      } catch {}
    }

    // ---------- 从 DSH 自己的 DOM 读取会话/轮号 ----------
    // 宿主的 conversation 根节点带 data-conversation-session；每个 flow item 带 data-chat-turn（宿主轮号）。
    // 这两个属性由 DSH 客户端直接渲染，不需要文本匹配，也不会因为重复提问而认错轮。
    function roots() {
      return Array.from(document.querySelectorAll('[data-conversation-session]')).filter((el) => el.getAttribute('data-conversation-session'));
    }
    function rootOf(el) { return el ? el.closest('[data-conversation-session]') : null; }
    function sessionOf(root) { return root ? (root.getAttribute('data-conversation-session') || '') : ''; }
    // 主对话 = 面积最大的 occurrence（右侧/内嵌的子代理对话不抢）
    function mainRoot() {
      const rs = roots();
      if (!rs.length) return null;
      let best = rs[0], bestArea = -1;
      for (const r of rs) {
        let area = 0;
        try { const b = r.getBoundingClientRect(); area = (b.width || 0) * (b.height || 0); } catch {}
        if (area > bestArea) { bestArea = area; best = r; }
      }
      return best;
    }
    function turnElOf(el) { return el ? el.closest('[data-chat-turn]') : null; }
    function turnNo(el) {
      const v = el && el.getAttribute('data-chat-turn');
      const n = Number(v);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    }
    function hiddenSet(sid) {
      if (!hiddenBySession.has(sid)) hiddenBySession.set(sid, new Set());
      return hiddenBySession.get(sid);
    }
    function hideEl(el) {
      if (!el) return;
      if (!el.hasAttribute('data-dml-hidden')) {
        // 记住宿主原本是否 hidden（折叠/自己隐藏的行），还原时按原样恢复
        el.setAttribute('data-dml-prev-hidden', el.hasAttribute('hidden') ? '1' : '0');
        el.setAttribute('data-dml-prev-style', el.style.display || '');
      }
      el.style.display = 'none';
      // 宿主的轮次导航/滚动用 [data-chat-turn]:not([hidden]) 过滤，跟着带上 hidden 更一致
      try { el.hidden = true; } catch {}
      el.setAttribute('data-dml-hidden', '1');
    }
    function unhideEl(el) {
      if (!el) return;
      const prevStyle = el.getAttribute('data-dml-prev-style');
      const prevHidden = el.getAttribute('data-dml-prev-hidden');
      if (prevStyle) el.style.display = prevStyle; else el.style.removeProperty('display');
      try { el.hidden = prevHidden === '1'; } catch {}
      el.removeAttribute('data-dml-hidden');
      el.removeAttribute('data-dml-prev-hidden');
      el.removeAttribute('data-dml-prev-style');
    }
    function unhideAllMarkers() {
      for (const el of document.querySelectorAll('[data-chat-turn][data-dml-hidden]')) unhideEl(el);
    }

    async function refreshHidden(sid) {
      if (!sid) return;
      try {
        const d = await api('/hidden?session=' + encodeURIComponent(sid));
        if (d && d.ok) {
          hiddenBySession.set(sid, new Set((d.hidden || []).filter((n) => Number.isSafeInteger(n))));
          lastHiddenFetch = Date.now();
        }
      } catch {}
    }
    async function syncSession() {
      const root = mainRoot();
      const sid = sessionOf(root);
      if (!sid) return;
      if (sid !== currentSession) {
        currentSession = sid;
        unhideAllMarkers();
        await refreshHidden(sid);
      } else if (Date.now() - lastHiddenFetch > 15000) {
        await refreshHidden(sid);
      }
    }
    function applyHidden() {
      for (const root of roots()) {
        const hs = hiddenSet(sessionOf(root));
        for (const el of root.querySelectorAll('[data-chat-turn]')) {
          const n = turnNo(el);
          if (n !== null && hs.has(n)) hideEl(el); else if (el.hasAttribute('data-dml-hidden')) unhideEl(el);
        }
      }
      applyRailHidden();
    }
    // 右侧轮次导轨/目录由宿主自己的 turnOutline 投影生成，不读 data-chat-turn 的 hidden；
    // 先把导轨按钮按 aria-label 里的轮号隐藏，真正移除要等关闭/重开会话后宿主重新投影。
    function applyRailHidden() {
      const hs = new Set();
      for (const root of roots()) for (const n of hiddenSet(sessionOf(root))) hs.add(n);
      if (!hs.size) {
        for (const btn of document.querySelectorAll('button[data-dml-rail-hidden]')) {
          btn.style.removeProperty('display');
          btn.removeAttribute('data-dml-rail-hidden');
        }
        return;
      }
      for (const btn of document.querySelectorAll('button[data-index][aria-label]')) {
        const label = btn.getAttribute('aria-label') || '';
        if (!/(轮|turn|round|第)/i.test(label)) continue;
        const m = label.match(/(\d+)/);
        if (!m) continue;
        const n = Number(m[1]);
        if (hs.has(n)) {
          btn.style.display = 'none';
          btn.setAttribute('data-dml-rail-hidden', '1');
        } else if (btn.hasAttribute('data-dml-rail-hidden')) {
          btn.style.removeProperty('display');
          btn.removeAttribute('data-dml-rail-hidden');
        }
      }
    }

    // ---------- 删除按钮：插到消息自带的复制按钮旁边 ----------
    const TRASH_PATHS = [
      'M3 6h18',
      'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6',
      'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
      'M10 11v6',
      'M14 11v6',
    ];
    const PAINT_ATTRS = ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'opacity', 'color'];
    function paintTrash(svg) {
      if (!svg) return;
      // 复制的图标是 16×16 的 viewBox，垃圾桶路径按 24×24 画；不换 viewBox 会被裁掉，看起来像没有图标
      try { svg.setAttribute('viewBox', '0 0 24 24'); } catch {}
      const NS = 'http://www.w3.org/2000/svg';
      const src = svg.querySelector('path, line, circle, rect, polyline, g');
      const inherited = {};
      for (const a of PAINT_ATTRS) {
        const v = (src && src.getAttribute(a)) || svg.getAttribute(a);
        if (v) inherited[a] = v;
      }
      if (!inherited.fill && !inherited.stroke) { inherited.fill = 'none'; inherited.stroke = 'currentColor'; }
      if (inherited.stroke && (!inherited['stroke-width'] || Number(inherited['stroke-width']) < 1.5)) inherited['stroke-width'] = '1.8';
      if (inherited.stroke) { inherited['stroke-linecap'] = inherited['stroke-linecap'] || 'round'; inherited['stroke-linejoin'] = inherited['stroke-linejoin'] || 'round'; }
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      for (const d of TRASH_PATHS) {
        const p = document.createElementNS(NS, 'path');
        p.setAttribute('d', d);
        for (const k in inherited) p.setAttribute(k, inherited[k]);
        svg.appendChild(p);
      }
    }
    function isCopyButton(btn) {
      const lab = [btn.getAttribute('aria-label'), btn.getAttribute('title'), btn.getAttribute('data-testid')].join(' ');
      return /复制|拷貝|copy/i.test(lab);
    }
    function insertTrash(copyBtn, turnEl, sid, n) {
      if (!copyBtn || !copyBtn.parentElement) return;
      const clock = copyBtn.closest('[data-clock]');
      // 每个消息动作条只插一个；提问条和回答条各插一个，点哪个都删同一轮
      if (clock && clock.querySelector('[data-dml-del]')) return;
      // 复制按钮通常被 Tooltip 包一层；如果这层只包着它，连外壳一起克隆，按钮排的间距/悬浮样式才一致
      const parent = copyBtn.parentElement;
      const wrap = parent && parent !== clock && parent.children.length === 1 ? parent : null;
      const host = wrap ? wrap.cloneNode(true) : copyBtn.cloneNode(true);
      const btn = host.matches && host.matches('button, [role="button"]') ? host : host.querySelector('button, [role="button"]');
      if (!btn) return;
      host.removeAttribute && host.removeAttribute('id');
      btn.removeAttribute('id');
      btn.setAttribute('data-dml-del', '1');
      btn.setAttribute('title', '删除这段对话');
      btn.setAttribute('aria-label', '删除这段对话');
      paintTrash(btn.querySelector('svg'));
      btn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        confirmDelete(sid, n, rootOf(turnEl));
      }, true);
      diag('inject', { sid, n });
      (wrap || copyBtn).insertAdjacentElement('afterend', host);
    }
    function injectInline() {
      for (const root of roots()) {
        const sid = sessionOf(root);
        const hs = hiddenSet(sid);
        // 提问条和回答条各有一个 [data-clock] 动作排，各自复制按钮旁都插一个垃圾桶；
        // 点哪个都删同一轮。代码块里的复制按钮没有 [data-clock]，不参与。
        for (const btn of root.querySelectorAll('button[aria-label], button[title], [role="button"][aria-label], [role="button"][title]')) {
          if (!isCopyButton(btn)) continue;
          if (!btn.closest('[data-clock]')) continue;
          const turnEl = turnElOf(btn);
          if (!turnEl || !root.contains(turnEl)) continue;
          const n = turnNo(turnEl);
          if (n === null || hs.has(n)) continue;
          insertTrash(btn, turnEl, sid, n);
        }
      }
    }

    function turnElsIn(root) {
      return Array.from(root.querySelectorAll('[data-chat-turn]'));
    }
    function hideFrom(root, n, sid) {
      if (!root) return;
      const hs = hiddenSet(sid);
      for (const el of turnElsIn(root)) {
        const m = turnNo(el);
        if (m !== null && m >= n) { hideEl(el); hs.add(m); }
      }
    }

    function confirmDelete(sid, n, root) {
      root = root || mainRoot();
      const later = root ? turnElsIn(root).filter((el) => { const m = turnNo(el); return m !== null && m > n && !el.hasAttribute('data-dml-hidden'); }).length : 0;
      const mask = document.createElement('div'); mask.className = 'dml-mask';
      const card = document.createElement('div'); card.className = 'dml-card';
      const h = document.createElement('h3'); h.textContent = '删除第 ' + n + ' 轮？';
      const p = document.createElement('p');
      const base = '内容会移入回收站，可还原；当前窗口立即隐藏。物理删除默认不执行，需显式 apply，或工作区启用 .session-rewrite-enabled。';
      const textFor = (trunc) => trunc
        ? '将删除第 ' + n + ' 轮及其后所有轮次（截断到这一轮）。' + base
        : '将删除第 ' + n + ' 轮（你的提问和它的回答）。' + base;
      p.textContent = textFor(false);
      const opt = document.createElement('label'); opt.className = 'dml-opt';
      const cb = document.createElement('input'); cb.type = 'checkbox';
      const os = document.createElement('span'); os.textContent = '同时删除其后的轮次（截断到这一轮）';
      if (!later) opt.style.display = 'none';
      cb.onchange = () => { p.textContent = textFor(cb.checked); };
      opt.appendChild(cb); opt.appendChild(os);
      const acts = document.createElement('div'); acts.className = 'dml-acts';
      const cancel = document.createElement('button'); cancel.className = 'dml-b'; cancel.textContent = '取消';
      cancel.onclick = () => mask.remove();
      const ok = document.createElement('button'); ok.className = 'dml-b danger'; ok.textContent = '删除';
      ok.onclick = async () => {
        ok.disabled = true; ok.textContent = '删除中…';
        const body = cb.checked
          ? { session: sid, from: n }
          : { session: sid, turns: String(n) };
        diag('delete-intent', { sid, n, truncate: cb.checked, body });
        const r = await api('/recycle', { method: 'POST', body: JSON.stringify(body) });
        diag('delete-result', { sid, n, ok: !!(r && r.ok), error: (r && (r.error || r.msg)) || '', deferred: !!(r && r.deferred) });
        if (r && r.ok) {
          mask.remove();
          if (cb.checked) hideFrom(root, n, sid);
          else { const el = root && root.querySelector('[data-chat-turn="' + n + '"]'); hideEl(el); hiddenSet(sid).add(n); }
          toast('已从对话中移除（默认仅隐藏，回收站可恢复）；物理删除需显式 apply 或启用 .session-rewrite-enabled');
          refreshHidden(sid).then(applyHidden);
        } else {
          ok.disabled = false; ok.textContent = '删除';
          toast('删除失败：' + ((r && (r.error || r.msg)) || 'unknown'));
          refreshHidden(sid).then(applyHidden);
        }
      };
      acts.appendChild(cancel); acts.appendChild(ok);
      card.appendChild(h); card.appendChild(p); card.appendChild(opt); card.appendChild(acts);
      mask.appendChild(card);
      mask.onclick = (e) => { if (e.target === mask) mask.remove(); };
      document.body.appendChild(mask); modal = mask;
    }

    // ---------- 回收站 ----------
    function binPanelOpen() {
      if (binPanel) { binPanel.remove(); binPanel = null; return; }
      const sid = currentSession || sessionOf(mainRoot());
      const p = document.createElement('div'); p.className = 'dml-panel';
      const hd = document.createElement('div'); hd.className = 'dml-ph'; hd.textContent = '回收站';
      const close = document.createElement('button'); close.className = 'dml-b'; close.textContent = '关闭';
      close.style.marginLeft = 'auto'; close.onclick = () => { p.remove(); binPanel = null; };
      hd.appendChild(close);
      const bd = document.createElement('div'); bd.className = 'dml-pb'; bd.textContent = '加载…';
      p.appendChild(hd); p.appendChild(bd); document.body.appendChild(p); binPanel = p;
      api('/recycle-list?session=' + encodeURIComponent(sid || '')).then((d) => {
        bd.textContent = '';
        const items = (d && d.items) || [];
        if (!items.length) { bd.textContent = '回收站是空的'; return; }
        for (const it of items) {
          const row = document.createElement('div'); row.className = 'dml-row';
          const s = document.createElement('span');
          s.textContent = String(it.at).slice(5, 16).replace('T', ' ') + ' · turn ' + it.turns.join(',') + ' · ' + (it.user || '');
          const b = document.createElement('button'); b.className = 'dml-b'; b.textContent = '还原';
          b.onclick = async () => {
            b.disabled = true; b.textContent = '…';
            const r = await api('/recycle-restore', { method: 'POST', body: JSON.stringify({ session: sid, id: it.id }) });
            if (r && r.ok) {
              const hs = hiddenSet(sid);
              for (const n of it.turns) hs.delete(n);
              applyHidden();
              toast(r.canceled ? '已取消这次删除' : '已排队还原；显式 apply 后重新出现');
              row.remove();
            } else {
              b.disabled = false; b.textContent = '还原';
              toast('还原失败：' + ((r && r.error) || ''));
            }
          };
          row.appendChild(s); row.appendChild(b); bd.appendChild(row);
        }
      });
    }

    function onKey(e) { if (e.key === 'Escape') { if (modal) modal.remove(); if (binPanel) { binPanel.remove(); binPanel = null; } } }
    function onVisible() { if (document.hidden) return; scheduleScan(); }

    let scanning = false;
    async function scan() {
      if (scanning) return;
      scanning = true;
      lastScanAt = Date.now();
      try {
        try { await syncSession(); } catch (e) { diag('error:sync', { message: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 1200) }); }
        try { applyHidden(); } catch (e) { diag('error:hidden', { message: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 1200) }); }
        try { injectInline(); } catch (e) { diag('error:inject', { message: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 1200) }); }
        if (Date.now() - lastDiag > 30000) {
          lastDiag = Date.now();
          try {
            const rs = roots();
            const copyBtns = Array.from(document.querySelectorAll('button[aria-label], button[title]')).filter(isCopyButton);
            const dels = Array.from(document.querySelectorAll('[data-dml-del]'));
            const geom = (el) => {
              let rect = [0, 0, 0, 0], cs = null;
              try { const r = el.getBoundingClientRect(); rect = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; } catch {}
              try { if (typeof getComputedStyle === 'function') { const s = getComputedStyle(el); cs = { display: s.display, visibility: s.visibility, opacity: s.opacity, color: s.color, overflow: s.overflow }; } } catch {}
              return { n: turnNo(el.closest('[data-chat-turn]')), rect, cs };
            };
            const scrollEl = document.querySelector('[data-conversation-scroll]');
            diag('scan', {
              roots: rs.map((r) => { let w = 0, h = 0; try { const b = r.getBoundingClientRect(); w = Math.round(b.width); h = Math.round(b.height); } catch {} return { sid: sessionOf(r).slice(0, 30), w, h }; }),
              perSession: rs.map((r) => {
                const sid = sessionOf(r);
                const btns = Array.from(r.querySelectorAll('button[aria-label], button[title]')).filter(isCopyButton);
                return {
                  sid: sid.slice(0, 30),
                  turns: r.querySelectorAll('[data-chat-turn]').length,
                  copies: btns.length,
                  inClock: btns.filter((b) => !!b.closest('[data-clock]')).length,
                  dels: r.querySelectorAll('[data-dml-del]').length,
                  hidden: hiddenSet(sid).size,
                };
              }),
              turns: document.querySelectorAll('[data-chat-turn]').length,
              turnSample: Array.from(document.querySelectorAll('[data-chat-turn]')).slice(0, 12).map((e) => e.getAttribute('data-chat-turn')),
              copies: copyBtns.length,
              copyInTurn: copyBtns.filter((b) => !!b.closest('[data-chat-turn]')).length,
              copyInClock: copyBtns.filter((b) => !!b.closest('[data-clock]')).length,
              copyTurns: copyBtns.slice(0, 12).map((b) => turnNo(b.closest('[data-chat-turn]'))),
              copyInfo: copyBtns.slice(0, 6).map((b) => Object.assign(geom(b), { label: b.getAttribute('aria-label'), html: b.outerHTML.slice(0, 300) })),
              dels: dels.length,
              delTurns: dels.slice(0, 12).map((b) => turnNo(b.closest('[data-chat-turn]'))),
              delInfo: dels.slice(0, 6).map((b) => Object.assign(geom(b), { html: b.outerHTML.slice(0, 500), svg: b.querySelector('svg') ? b.querySelector('svg').outerHTML.slice(0, 400) : null, parentClass: b.parentElement ? String(b.parentElement.className) : null })),
              buttons: document.querySelectorAll('button').length,
              current: currentSession.slice(0, 30),
              hidden: currentSession ? hiddenSet(currentSession).size : -1,
              convoRoots: document.querySelectorAll('[data-conversation-root], [data-conversation-scroll]').length,
              scrollTop: scrollEl ? Math.round(scrollEl.scrollTop) : null,
            });
          } catch (e) { diag('error:diag', { message: String(e && e.message || e) }); }
        }
      } finally { scanning = false; }
    }
    function scheduleScan() {
      if (scanPending) return;
      scanPending = setTimeout(() => { scanPending = 0; scan(); }, 500);
    }

    function apply(ctx) {
      diag('apply', { hasCtx: !!ctx, hasEffect: !!(ctx && typeof ctx.effect === 'function') });
      if (!ctx || typeof ctx.effect !== 'function') return;
      ctx.effect(() => {
        style();
        scan();
        // MutationObserver already reacts to streaming, so the timer is only a slow
        // safety net for missed mutations; skip it entirely while the tab is hidden.
        scanTimer = setInterval(() => { if (!document.hidden) scan(); }, 5000);
        const mo = new MutationObserver(scheduleScan);
        try { mo.observe(document.body, { childList: true, subtree: true }); } catch {}
        document.addEventListener('visibilitychange', onVisible);
        document.addEventListener('keydown', onKey, true);
        binBtn = document.createElement('button');
        binBtn.className = 'dml-bin'; binBtn.title = '回收站'; binBtn.textContent = '♻';
        binBtn.onclick = binPanelOpen;
        document.body.appendChild(binBtn);
        return () => {
          clearInterval(scanTimer); scanTimer = null;
          if (scanPending) { clearTimeout(scanPending); scanPending = 0; }
          try { mo.disconnect(); } catch {}
          document.removeEventListener('visibilitychange', onVisible);
          document.removeEventListener('keydown', onKey, true);
          if (binBtn) { binBtn.remove(); binBtn = null; }
          if (binPanel) { binPanel.remove(); binPanel = null; }
          if (modal) { modal.remove(); modal = null; }
          if (styleEl) { styleEl.remove(); styleEl = null; }
        };
      });
    }
    const inject = [];
    exports.apply = apply;
    exports.inject = inject;
    // Small, DOM-free export used by test/client-contract.test.mjs to pin the Host's
    // attribute contract. It looks unused in production on purpose — do not delete it,
    // or that test loses its entry point.
    exports.__test = { turnNo, sessionOf, rootOf, turnElOf };
    return module.exports;
  }
});
