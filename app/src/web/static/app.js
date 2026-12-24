/*
 * Fenhao page behaviour: every script the pages run, served as /static/app.js.
 *
 * Pages contain no inline <script> and no on*= attributes, so the Content
 * Security Policy can say `script-src 'self'` (security.ts). Each block below
 * looks for its own element and does nothing on pages without it. Values the
 * server computes (currency per account, trade rules) arrive as JSON in data-
 * attributes, HTML-escaped like any other attribute.
 *
 * This file is plain JavaScript for every browser the app supports: no build
 * step, no modules, no template literals (it used to live inside TypeScript
 * template literals, which is why some comments still mention them).
 */

/*
 * Text the script writes itself. The Chinese is the key and the default; in
 * another UI language the server puts the translations on the element as
 * data-i18n (JSON keyed by the Chinese, i18n/index.ts jsMessages), and {name}
 * placeholders are filled from vars. No dictionary lives in this file.
 */
function i18n(el){
  var d = {};
  try { d = JSON.parse((el && el.getAttribute('data-i18n')) || '{}'); } catch(e) { d = {}; }
  return function(key, vars){
    var s = d[key] || key;
    return s.replace(/\{(\w+)\}/g, function(m, k){ return vars && k in vars ? String(vars[k]) : m; });
  };
}

/* ==== Layout (every page) ==== */
(function(){
  var k='theme', r=document.documentElement, s=localStorage.getItem(k);
  if(s) r.dataset.theme=s;
  document.getElementById('tt').onclick=function(){
    var cur=r.dataset.theme||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light');
    var next=cur==='dark'?'light':'dark';
    r.dataset.theme=next; localStorage.setItem(k,next);
  };
})();
/* 更多 opens and closes by itself (<details>); this only closes it on a click
   elsewhere or Escape, the way a menu is expected to behave. */
(function(){
  var m=document.getElementById('navmore'); if(!m) return;
  document.addEventListener('click', function(e){ if(m.open && !m.contains(e.target)) m.open=false; });
  document.addEventListener('keydown', function(e){
    if(e.key==='Escape' && m.open){ m.open=false; m.querySelector('summary').focus(); }
  });
})();
/* Installable app: the worker caches static files only and never a ledger page
   (pwa.ts). Browsers allow it on localhost and HTTPS only; on a plain-HTTP LAN
   address this is a no-op and the site works as before. */
if('serviceWorker' in navigator && window.isSecureContext){
  navigator.serviceWorker.register('/sw.js').catch(function(){});
}
/*
 * Keep the scroll position across links that only change how the page is
 * filtered.
 *
 * The exclude buttons on the pies are ordinary links, so clicking one is a full
 * navigation and the browser starts the new page at the top. On the report the
 * rings sit a long way down: press minus on 汽車 and you are looking at the
 * page header instead of the chart you were adjusting.
 *
 * Position is stashed per URL path on the way out and restored on the way in,
 * then cleared so an ordinary visit to the same page still starts at the top.
 * No JS means no restore and a normal navigation -- nothing breaks, it just
 * jumps like it used to.
 */
(function(){
  var KEY='keepscroll:'+location.pathname;
  document.addEventListener('click', function(e){
    var a=e.target.closest?e.target.closest('a[data-keep]'):null;
    if(a) sessionStorage.setItem(KEY, String(window.scrollY));
  });
  var y=sessionStorage.getItem(KEY);
  if(y===null) return;
  sessionStorage.removeItem(KEY);
  var to=parseInt(y,10)||0;
  // The browser restores scroll itself, and it does it after this script runs --
  // a single rAF here was overwritten every time and the page still landed at the
  // top. Turn its restoration off for this navigation, put it back afterwards so
  // the back button keeps working.
  var prev=history.scrollRestoration;
  try { history.scrollRestoration='manual'; } catch (err) { /* older browsers */ }
  var tries=0;
  (function settle(){
    window.scrollTo(0, to);
    if(++tries<5 && Math.abs(window.scrollY-to)>2) return requestAnimationFrame(settle);
    try { history.scrollRestoration=prev; } catch (err) { /* ignore */ }
  })();
  addEventListener('load', function(){ window.scrollTo(0, to); });
})();

/* ---- Behaviour that used to be inline attributes ----
   The CSP refuses inline script, so forms say what they need in data-
   attributes and these listeners act on them:
     data-confirm="..."      ask before submitting (was onsubmit="return confirm(...)")
     data-prompt="..."       ask for a text, put it in the field named by
     data-prompt-field="x"   data-prompt-field, cancel on an empty answer
     data-autosubmit         submit the form when this control changes
     data-disables="sel"     a checkbox that disables the matching control in its form */
document.addEventListener('submit', function (e) {
  var f = e.target;
  if (!f || !f.getAttribute) return;
  var q = f.getAttribute('data-confirm');
  if (q !== null && !window.confirm(q)) { e.preventDefault(); return; }
  var p = f.getAttribute('data-prompt');
  if (p !== null) {
    var r = window.prompt(p);
    if (!r) { e.preventDefault(); return; }
    var field = f.elements[f.getAttribute('data-prompt-field') || ''];
    if (field) field.value = r;
  }
});
document.addEventListener('change', function (e) {
  var t = e.target;
  if (!t || !t.getAttribute) return;
  if (t.hasAttribute('data-autosubmit') && t.form) t.form.submit();
  var sel = t.getAttribute('data-disables');
  if (sel && t.form) {
    var other = t.form.querySelector(sel);
    if (other) other.disabled = t.checked;
  }
});

/* ==== 總覽: the allocation card follows 淨值走勢 ==== */
/*
 * With the pointer on a month of the chart, the ring, legend and card hint
 * show that month-end; off the chart they go back to today, which is the page
 * as served. pages.ts puts every month into data-hist: centre, sub and hint as
 * text, each legend row's amount (null: nothing that month) and share (null:
 * excluded) already rounded, and the month's warnings; only commas and % are
 * added here. A click holds the month so the legend can be reached, and
 * another click on the chart lets go. On a touchscreen a sideways drag picks
 * the month and lifting the finger holds it; 回到今天 lets go. While a month
 * shows, each class links to /class as of that month-end.
 */

/* Month i as the legend and the ring will show it. The ring is drawn from the
   shares, so its slices and titles agree with the legend. No DOM: the check
   runs it as is. */
function allocMonth(data, i, labels){
  var m=data.m[i], rows=[], arcs=[], sum=0, j, a, p;
  for(j=0;j<m[4].length;j++){
    a=m[4][j]; p=m[5][j];
    rows.push({
      hidden: a===null,
      amt: a===null ? '' : String(a).replace(/\B(?=(\d{3})+(?!\d))/g, ','),
      pct: p===null ? '—' : a===null ? '' : p.toFixed(1)+'%'
    });
    if(a!==null && p) sum+=p;
  }
  for(j=0;j<m[4].length;j++){
    a=m[4][j]; p=m[5][j];
    if(a===null || !p) continue;
    arcs.push({ slot: data.s[j]%8, frac: p/sum, title: labels[j]+': '+p.toFixed(1)+'%' });
  }
  return { rows: rows, arcs: arcs, centre: m[1], sub: m[2], hint: m[3], notes: m[6], on: m[7] };
}

(function(){
  var root=document.getElementById('alloc-hist'), chart=document.getElementById('nw');
  if(!root || !chart) return;
  var tr=i18n(root), data;
  try { data=JSON.parse(root.getAttribute('data-hist')); } catch(e) { return; }
  var cols=chart.querySelectorAll('g.hov');
  if(!data || !data.m || !data.g || cols.length!==data.m.length) return;
  var section=root.closest('section'), hint=section ? section.querySelector('header .hint') : null;
  var saved=root.innerHTML, savedHint=hint ? hint.textContent : '';
  var size=data.g[0], rr=data.g[1], sw=data.g[2], c=size/2;
  var last=data.m.length-1, shown=last, held=false, touch=false;
  function esc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

  function status(){
    for(var j=0;j<cols.length;j++) cols[j].classList.toggle('on', held && j===shown);
    var p=root.querySelector('.alloc-when');
    if(!p || shown===last) return;
    p.hidden=false;
    // A tap on a touchscreen picks a month rather than letting go, so there
    // only 回到今天 does.
    var how=touch ? (held ? tr('已固定在這個月') : '') : held ? tr('已固定在這個月，點走勢圖放開') : tr('點走勢圖可以固定在這個月');
    var m=data.m[shown];
    p.querySelector('span').textContent=[m[2], m[6], how].filter(Boolean).join(' · ');
    p.querySelector('[data-today]').hidden=!held;
  }
  function show(i){
    if(i<0) i=last;
    if(i===last) held=false;
    if(i===shown){ status(); return; }
    shown=i;
    root.innerHTML=saved;
    if(hint) hint.textContent=savedHint;
    if(i!==last) paint(i);
    status();
  }
  function paint(i){
    var rows=root.querySelectorAll('.legend li[data-k]'), labels=[], j;
    for(j=0;j<rows.length;j++) labels.push(rows[j].querySelector('.lg-label').textContent);
    var v=allocMonth(data, i, labels);
    for(j=0;j<rows.length;j++){
      var li=rows[j], amt=li.querySelector('.lg-amt');
      li.hidden=v.rows[j].hidden;
      (amt.querySelector('s') || amt).textContent=v.rows[j].amt;
      li.querySelector('.lg-pct').textContent=v.rows[j].pct;
      // Restored from `saved` when the month goes, so today's link comes back.
      var link=li.querySelector('.lg-label a');
      if(link) link.href='/class?code='+encodeURIComponent(li.getAttribute('data-k'))+'&on='+v.on;
    }
    var now=root.querySelectorAll('[data-now]');
    for(j=0;j<now.length;j++) now[j].hidden=true;
    // Today may have no ring at all (nothing held, or all of it excluded): the
    // month gets one of its own, as charts.ts donut() draws it.
    var html='<svg viewBox="0 0 '+size+' '+size+'" width="'+size+'" height="'+size+'" class="donut">';
    var circ=2*Math.PI*rr, acc=0;
    for(j=0;j<v.arcs.length;j++){
      var f=v.arcs[j].frac, len=Math.max(0, f*circ-2);
      html+='<circle cx="'+c+'" cy="'+c+'" r="'+rr+'" fill="none" stroke-width="'+sw+'" class="arc s'+v.arcs[j].slot+
        '" stroke-dasharray="'+len.toFixed(2)+' '+(circ-len).toFixed(2)+'" stroke-dashoffset="'+(-acc*circ).toFixed(2)+
        '" transform="rotate(-90 '+c+' '+c+')"><title>'+esc(v.arcs[j].title)+'</title></circle>';
      acc+=f;
    }
    html+='<text x="'+c+'" y="'+(c-2)+'" class="donut-value" text-anchor="middle">'+esc(v.centre)+'</text>'+
      '<text x="'+c+'" y="'+(c+16)+'" class="donut-sub" text-anchor="middle">'+esc(v.sub)+'</text></svg>';
    var ring=root.querySelector('svg.donut') || root.querySelector('.empty');
    if(ring) ring.outerHTML=html;
    if(hint) hint.textContent=v.hint;
  }
  // The month under the pointer. elementFromPoint rather than the event target:
  // a touch keeps the element it started on as its target for the whole drag.
  function at(e){
    var el=document.elementFromPoint(e.clientX, e.clientY), g=el && el.closest ? el.closest('g.hov') : null;
    return g ? Array.prototype.indexOf.call(cols, g) : -1;
  }

  chart.addEventListener('pointerdown', function(e){
    touch=e.pointerType!=='mouse';
    if(touch){ held=false; show(at(e)); }
  });
  chart.addEventListener('pointermove', function(e){
    if(e.pointerType==='mouse' && held) return;
    var i=at(e); if(i>=0) show(i);
  });
  chart.addEventListener('pointerup', function(e){
    if(e.pointerType!=='mouse'){ held=shown!==last; status(); }
  });
  // The page took the gesture as a scroll: put back today.
  chart.addEventListener('pointercancel', function(){ held=false; show(last); });
  chart.addEventListener('pointerleave', function(e){ if(e.pointerType==='mouse' && !held) show(last); });
  chart.addEventListener('click', function(e){
    if(touch) return;
    var i=at(e);
    if(held){ held=false; show(i); }
    else if(i>=0 && i!==last){ held=true; show(i); }
  });
  root.addEventListener('click', function(e){
    var a=e.target.closest ? e.target.closest('[data-today]') : null;
    if(!a) return;
    e.preventDefault();
    held=false; show(last);
  });
})();

/* ==== 投資組合: exclude a holding from the totals, sort in place ==== */
/*
 * Sort in place instead of reloading.
 *
 * The header links still work as ordinary links -- that is the no-JS path and
 * keeps the URL shareable -- but a click is intercepted so the page does not
 * jump back to the top, which is the whole reason this exists. The URL is
 * rewritten with replaceState so a reload lands on the same ordering.
 *
 * Delegated from document rather than bound to each link: this script is
 * emitted inside the page body and the 已平倉 table renders after it, so a
 * querySelectorAll at parse time missed those links entirely -- clicks there
 * fell through to the server and reloaded, which is exactly the behaviour being
 * removed. Delegation makes placement irrelevant.
 *
 * Values are parsed from the rendered text rather than duplicated into data
 * attributes: every sortable column is a formatted number, a percentage or an
 * ISO date, and "—" / "未滿一年" are the only non-values. One place to get
 * wrong beats two places to keep in sync.
 *
 * The date test uses [0-9] rather than \d on purpose: this script lives inside
 * a TypeScript template literal, which eats the backslash, so /^\d{4}/ reached
 * the browser as /^dddd/ and never matched. Every 起始 cell then fell through to
 * parseFloat("2026-05-15") === 2026, every row compared equal, and sorting by
 * date silently did nothing while the arrow moved as if it had.
 */
/* ---- 暫時排除某一檔不計入合計 ----
   Client-side and not persisted: this answers "what does it look like without
   this one holding" in the moment, and a filter that survives a reload is a filter you
   forget you set and then misread the totals through.

   Recomputed from data-* on each row rather than from the printed cells: the
   rows are in their own currency and the footer in TWD, so subtracting what is
   on screen would be wrong for every USD, HKD and CNY line. */
document.addEventListener('click', function (e) {
  var b = e.target.closest ? e.target.closest('button.excl') : null;
  if (!b) return;
  var tr = b.closest('tr');
  var table = b.closest('table');
  if (!tr || !table) return;
  // Strings from the nearest data-i18n (the portfolio page puts it on the table or a wrapper).
  var msg = i18n(b.closest('[data-i18n]'));
  tr.classList.toggle('excluded');
  b.textContent = tr.classList.contains('excluded') ? '+' : '−';
  b.title = tr.classList.contains('excluded') ? msg('加回合計') : msg('不計入合計');

  var live = Array.prototype.slice
    .call(table.querySelectorAll('tbody tr'))
    .filter(function (r) { return !r.classList.contains('excluded'); })
    .map(function (r) { return r.querySelector('button.excl'); })
    .filter(Boolean);
  var all = table.querySelectorAll('tbody tr').length;
  function sum(k) {
    return live.reduce(function (t, el) { return t + (parseFloat(el.dataset[k]) || 0); }, 0);
  }
  var fmt = function (n) { return n.toLocaleString('en-US', { maximumFractionDigits: 0 }); };
  var sign = function (n) { return n > 0 ? 'up' : n < 0 ? 'down' : ''; };
  var col = function (n) { return n ? '<span class="' + sign(n) + '">' + fmt(n) + '</span>' : '<span class="dim">—</span>'; };

  // Held and closed tables total different things; each footer cell says which
  // via data-t, so this fills in only the keys the table in hand actually has.
  var inv = sum('inv');
  var v = {
    n: msg('合計') + ' <span class="dim tiny">' + (live.length < all ? msg('{live}/{all} 檔 · ', {live: live.length, all: all}) : '') + (b.getAttribute('data-base') || '') + '</span>',
    inv: inv ? fmt(inv) : '<span class="dim">—</span>',
    mv: fmt(sum('mv')),
    back: fmt(sum('back')),
    rea: col(sum('rea')),
    inc: sum('inc') ? '<span class="up">' + fmt(sum('inc')) + '</span>' : '<span class="dim">—</span>',
    unr: col(sum('unr')),
    price: col(sum('gain') - sum('inc')),
    gain: col(sum('gain')),
  };
  // Held: 已實現 + 配息 + 未實現. Closed: 損益 straight from the row.
  var gain = live.length && live[0].dataset.gain !== undefined
    ? sum('gain')
    : sum('rea') + sum('inc') + sum('unr');
  v.ret = inv ? '<span class="' + sign(gain) + '">' + (gain / inv * 100).toFixed(1) + '%</span>' : '<span class="dim">—</span>';

  table.querySelectorAll('tfoot [data-t]').forEach(function (el) {
    var k = el.dataset.t;
    if (v[k] !== undefined) el.innerHTML = v[k];
  });
});

document.addEventListener('click', function (e) {
  var a = e.target.closest ? e.target.closest('a.sortlink') : null;
  if (!a) return;
  var th = a.closest('th');
  var table = a.closest('table');
  var tbody = table && table.querySelector('tbody');
  if (!th || !tbody) return;
  e.preventDefault();

  function value(td) {
    // A cell may state its sort value explicitly. Only two do -- 期間 and 年化,
    // whose rendered text ("2 年 4 個月", ">9999%") has no number to parse.
    var v = td && td.querySelector && td.querySelector('[data-v]');
    if (v) {
      var n0 = parseFloat(v.getAttribute('data-v'));
      return isNaN(n0) ? null : n0;
    }
    var t = ((td && td.textContent) || '').trim();
    if (!t || t === '—') return null;
    if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}/.test(t)) return Date.parse(t.slice(0, 10));
    var n = parseFloat(t.replace(/,/g, '').replace(/%/g, ''));
    return isNaN(n) ? null : n;
  }

  var idx = Array.prototype.indexOf.call(th.parentNode.children, th);
  var desc = a.dataset.dir !== 'desc';          // toggle; unset sorts desc first
  var rows = Array.prototype.slice.call(tbody.querySelectorAll('tr'));
  rows.sort(function (x, y) {
    var p = value(x.children[idx]);
    var q = value(y.children[idx]);
    if (p === null && q === null) return 0;
    if (p === null) return 1;                   // nulls last, either direction
    if (q === null) return -1;
    return desc ? q - p : p - q;
  });
  rows.forEach(function (r) { tbody.appendChild(r); });

  // Arrows belong to this table only -- each class table sorts independently.
  table.querySelectorAll('a.sortlink').forEach(function (o) {
    o.classList.remove('on');
    o.dataset.dir = '';
    var s = o.querySelector('.arr');
    if (s) s.textContent = '';
  });
  a.classList.add('on');
  a.dataset.dir = desc ? 'desc' : 'asc';
  var arr = a.querySelector('.arr');
  if (arr) arr.textContent = desc ? ' ▾' : ' ▴';
  try {
    history.replaceState(null, '', a.getAttribute('href'));
  } catch (err) { /* blocked history -- the sort still happened */ }
});

/* ==== 新增投資標的 ==== */
(function(){
  var form=document.getElementById('secform'); if(!form) return;
  var msg=i18n(form);
  // Server-computed lookups travel as JSON in data- attributes, not as script.
  var HINT = JSON.parse(form.getAttribute('data-hint') || '{}');
  var PREFIX = JSON.parse(form.getAttribute('data-prefix') || '{}');
  var name=document.getElementById('sec-name'), cls=document.getElementById('sec-class'),
      src=document.getElementById('sec-src'), sym=document.getElementById('sec-sym'),
      mk=document.getElementById('sec-mk'), acc=document.getElementById('sec-acc'),
      wrap=document.getElementById('sec-accwrap'), hint=document.getElementById('sec-hint');
  function sync(){
    var manual = src.value === 'manual';
    sym.disabled = manual;
    sym.required = !manual;
    if(manual) sym.value = '';
    wrap.style.display = mk.checked ? '' : 'none';
    acc.placeholder = (PREFIX[cls.value] || msg('股票_')) + (name.value.trim() || msg('標的名稱'));
    hint.textContent = HINT[src.value] || '';
  }
  [name, cls, src, mk].forEach(function(e){ e.addEventListener('input', sync); e.addEventListener('change', sync); });
  sync();
})();

/* ==== 記一筆 ==== */
(function(){
  var f=document.getElementById('ef'); if(!f) return;
  var msg=i18n(f);
  var acc=document.getElementById('acc'), K='lastAccount';
  var data=function(k, d){ return JSON.parse(f.getAttribute('data-' + k) || d); };
  /* 'edit': correcting a recorded entry; 'retry': a form the server refused and
     sent back. Every field already says what it should, blank ones included, so
     nothing is filled in, cleared or worked out until the user changes it. */
  var KEEP=f.getAttribute('data-keep');
  // The stored trade of the entry being corrected.
  var WAS=data('was', 'null');
  function sync(){
    var t=f.querySelector('input[name=type]:checked').value;
    f.querySelectorAll('.only-transfer').forEach(function(e){e.style.display=t==='transfer'?'':'none'});
    f.querySelectorAll('.not-transfer').forEach(function(e){e.style.display=t==='transfer'?'none':''});
  }
  f.querySelectorAll('input[name=type]').forEach(function(r){r.onchange=sync});

  /* ---- 跨幣別轉帳 ----
     The two sides of a transfer are only the same number when the currencies
     match. Saying so in the label, and showing the rate the two boxes imply,
     turns "why is this box here" into "this is the AUD that actually landed". */
  var CUR = data('cur', '{}');
  var toAcc=f.querySelector('select[name=toAccountId]'), tfamt=document.getElementById('tfamt'),
      fxh=document.getElementById('fx-hint');
  // A recorded transfer that says nothing about what arrived: blank leaves it so.
  var NONE=tfamt && tfamt.getAttribute('data-blank');
  function fxSync(){
    if(!fxh) return;
    var a=CUR[acc.value], b=CUR[toAcc.value];
    var cross = a && b && a !== b;
    tfamt.required = !!cross && !NONE;
    if(!tfamt.disabled) tfamt.placeholder = NONE || (cross ? msg('實際入帳的 {cur}', {cur: b}) : msg('留空 = 同金額'));
    if(!cross){ fxh.textContent=''; return; }
    var out=parseFloat((f.querySelector('input[name=amount]').value||'').replace(/,/g,''));
    var inn=parseFloat((tfamt.value||'').replace(/,/g,''));
    fxh.textContent = ' · ' + a + ' → ' + b +
      (out>0 && inn>0 ? msg('，1 {a} = {rate} {b}', {a: a, rate: (inn/out).toFixed(4), b: b}) : NONE ? '' : msg('，必填'));
  }
  [acc, toAcc, tfamt, f.querySelector('input[name=amount]')].forEach(function(e){
    if(e){ e.addEventListener('input', fxSync); e.addEventListener('change', fxSync); }
  });
  f.querySelectorAll('input[name=type]').forEach(function(r){r.addEventListener('change', fxSync)});

  sync();
  fxSync();
  // Remember the account between entries -- most days it is the same one.
  if(!KEEP && !acc.value){ var last=localStorage.getItem(K); if(last) acc.value=last; }
  // Copying a past entry means the amount is the one thing usually changed --
  // preselect it so the first keystroke replaces it.
  var amt=f.querySelector('input[name=amount]');
  if(!KEEP && amt && amt.value) amt.select();
  f.addEventListener('submit',function(){ if(KEEP!=='edit' && acc.value) localStorage.setItem(K,acc.value); });
  f.querySelectorAll('.chip').forEach(function(b){
    b.onclick=function(){ document.getElementById('cat').value=b.dataset.cat; };
  });

  /* ---- 投資交易 ----
     ids are prefixed tr- because the layout header already owns id="tt" (the
     theme toggle). getElementById returned that button, so every .value write
     landed on a <button> and tradeType submitted empty -- the transaction saved
     with no trades row at all, silently. */
  var INVEST = data('invest', '[]');        // 投資帳戶 id
  var INVCASH = data('invcash', '{}');      // 投資帳戶 -> 帳戶內現有現金
  var ACCSEC = data('accsec', '{}');        // 帳戶 -> 慣用標的
  var KINDS  = data('kinds', '{}');         // 交易類型的規則
  var box=document.getElementById('tradebox'), tt=document.getElementById('tr-type'),
      ss=document.getElementById('tr-sec'), tq=document.getElementById('tr-qty'),
      tp=document.getElementById('tr-price'), tc=document.getElementById('tr-fee'),
      calc=document.getElementById('tr-calc');
  function val(s){ var v=parseFloat((s||'').replace(/,/g,'')); return isNaN(v)?0:v; }
  function num(el){ return val(el.value); }
  function fmt(n){ return n.toLocaleString('en-US',{maximumFractionDigits:2}); }
  // `by` is the control the user changed; there is none on the first run.
  function tradeSync(by){
    var isInv = INVEST.indexOf(parseInt(acc.value,10)) >= 0;
    // The trade a recorded entry carries stays in sight and stays in the form:
    // naming a bank account must not take the holding away without a word. One
    // that has none and cannot get one (a coupon) has nothing to show here.
    box.hidden = tt.value ? !isInv && !WAS : !isInv || tt.disabled;
    if(!isInv && !WAS && (by || !KEEP)){ tt.value=''; }
    var k = KINDS[tt.value];
    // Picking the account usually determines the security: one holding each.
    if(isInv && !ss.value && ACCSEC[acc.value] && (!KEEP || (by===acc && !WAS))) ss.value = ACCSEC[acc.value];
    [tq,tp,tc].forEach(function(e){ e.closest('label').style.display = k ? '' : 'none'; });
    var fw=document.getElementById('tr-fundwrap');
    if(fw) fw.style.display = (k && k.sign!==0) ? '' : 'none';
    // Warn before the bank gets debited twice. A 定期定額 whose recurring post has
    // already run leaves the money inside the fund account; picking a bank here
    // sends it a second time, and nothing about the saved rows says so.
    var ch=document.getElementById('tr-cashhint');
    if(ch){
      var info = INVCASH[acc.value];
      var held = info ? parseFloat(info.cash.replace(/,/g,'')) : 0;
      // Looked up here rather than reusing the outer fund variable: that one is
      // assigned further down this script, so on first render it is still
      // undefined and the warning silently never appeared. (No backticks in this
      // comment -- the whole script is inside a template literal.)
      var fsel = document.getElementById('tr-fund');
      if(WAS && WAS.funded){
        // Its transfer is recorded already; saving corrects that one.
        ch.innerHTML='';
      } else if(isInv && k && k.sign!==0 && fsel && fsel.value && CUR[fsel.value]!==CUR[acc.value]){
        ch.textContent = msg('這兩個帳戶幣別不同（{a}、{b}），程式不知道換匯後的金額，這樣不能存檔。資金來源請選「不撥款」，再另外記一筆轉帳，兩邊都填實際的金額。', {a: CUR[acc.value], b: CUR[fsel.value]});
      } else if(isInv && k && k.sign<0 && held > 0.5 && fsel && fsel.value){
        ch.innerHTML = msg('<b class="neg">這個帳戶已經有 {cash} {cur} 的現金</b>（週期過帳撥進來的錢還沒用掉）。資金來源選了銀行，存檔會<b>再</b>撥一次 —— 同一筆買進會讓銀行被扣兩次。如果是用帳戶內那筆錢買的，請把資金來源改成「不撥款」。', {cash: info.cash, cur: info.currency});
      } else if(isInv && k && k.sign<0 && held > 0.5){
        ch.innerHTML = '<span class="dim">' + msg('這個帳戶有 {cash} {cur} 現金可用，不會再向銀行撥款。', {cash: info.cash, cur: info.currency}) + '</span>';
      } else { ch.innerHTML=''; }
    }
    if(k){
      tp.closest('label').style.display = k.amountFromQty ? '' : 'none';
      tc.closest('label').style.display = k.amountFromQty ? '' : 'none';
      // The trade type decides income vs expense; letting them disagree would
      // put a buy on the income side and corrupt every balance.
      var want = f.querySelector('input[name=type][value="'+k.txType+'"]');
      if(want && !want.checked && (!KEEP || by===tt)){ want.checked=true; sync(); }
      // Brokers round: a recorded total can be a cent off its figures. While the
      // figures are the recorded ones, so is the total.
      var kept = WAS && tt.value===WAS.tradeType && num(tq)===val(WAS.quantity) && num(tp)===val(WAS.price) && num(tc)===val(WAS.commission);
      var fill = by || WAS || !KEEP;
      if(k.amountFromQty){
        var gross = num(tq)*num(tp), fee = num(tc);
        var total = kept ? val(WAS.amount) : k.txType==='expense' ? gross+fee : gross-fee;
        if(fill) amt.value = kept ? WAS.amount : total ? total.toFixed(2).replace(/\.00$/,'') : '';
        amt.readOnly = true;
        // The option reads 「name（CUR）」, or "name (CUR)" in English.
        var fn = fund && fund.value && CUR[fund.value]===CUR[acc.value] ? fund.selectedOptions[0].textContent.replace(/(（| \()[^（(]*$/, '') : null;
        calc.textContent = msg('{qty} 股 × {price}', {qty: fmt(num(tq)), price: fmt(num(tp))})+
          (fee ? msg(k.txType==='expense' ? ' ＋ 手續費 {fee}' : ' － 手續費 {fee}', {fee: fmt(fee)}) : '')+
          msg(kept ? ' ＝ {total}（帳上的金額；改了股數、單價或手續費才會重算）' : ' ＝ {total}（金額自動計算）', {total: fmt(total)})+
          (WAS && WAS.funded ? msg('，資金轉帳會一起更新')
            : fn ? msg(k.txType==='expense' ? '，並自動產生 {fund} → 本帳戶 的撥款'
                                            : '，並自動產生 本帳戶 → {fund} 的入帳', {fund: fn}) : '');
      } else if(k.sign===0){
        if(fill) amt.value = kept ? WAS.amount : '0';
        amt.readOnly=true;
        calc.textContent=msg('純股數變動，金額為 0');
      } else {
        amt.readOnly=false;
        calc.textContent=amt.disabled ? '' : msg('配息金額請直接填在上面的「金額」；股數與單價不影響金額');
      }
    } else { amt.readOnly=false; calc.textContent=''; }
  }
  var fund=document.getElementById('tr-fund'), FK='lastFunding';
  // The bank of last time, until one is chosen here. Only for an account in its currency:
  // the transfer that pays for the trade has the same amount on both sides.
  var usual = !KEEP && fund && !fund.value ? localStorage.getItem(FK) : null;
  function fundSync(){ if(usual) fund.value = CUR[usual]===CUR[acc.value] ? usual : ''; }
  fundSync();
  if(fund) fund.addEventListener('change', function(){
    usual = null;
    if(KEEP!=='edit') localStorage.setItem(FK, fund.value);
    // Changing the funding source is exactly when the double-debit warning needs
    // to appear or clear, and tradeSync is what renders it.
    tradeSync(fund);
  });
  if(box){
    acc.addEventListener('change', function(){ if(!WAS) ss.value=''; fundSync(); tradeSync(acc); });
    [tt,tq,tp,tc].forEach(function(e){
      function changed(){ tradeSync(e); }
      e.addEventListener('input', changed); e.addEventListener('change', changed);
    });
    tradeSync();
    // Arriving from a holding's 買入／賣出 button, the account and trade type are
    // already chosen and the amount field is read-only -- autofocus would park
    // the cursor somewhere that cannot be typed into. 股數 is the first thing
    // actually left to fill in. (Without autofocus the page has something to say
    // above the form, and the cursor stays out of it.)
    if(tt.value && amt.readOnly && amt.getAttribute('autofocus')!==null) tq.focus();
  }
})();

/* ==== 週期收支 edit form: transfer-only fields ==== */
(function () {
  var f = document.querySelector('form[data-typesync]'); if (!f) return;
  function sync() {
    var t = (f.querySelector('input[name=type]:checked') || {}).value;
    f.querySelectorAll('.only-transfer').forEach(function (e) { e.style.display = t === 'transfer' ? '' : 'none'; });
    f.querySelectorAll('.not-transfer').forEach(function (e) { e.style.display = t === 'transfer' ? 'none' : ''; });
  }
  f.querySelectorAll('input[name=type]').forEach(function (r) { r.addEventListener('change', sync); });
  sync();
})();

/* ==== 快速記帳 ==== */
(function(){
  var acc=document.getElementById('q-acc'), cur=document.getElementById('q-cur');
  if(acc&&cur) acc.addEventListener('change', function(){
    var o=acc.options[acc.selectedIndex]; cur.textContent=o?o.getAttribute('data-cur'):'';
  });
  // The phone's own calendar day, not the server's, unless a date came back with an error.
  var d=document.getElementById('q-date');
  if(d && !d.hasAttribute('data-keep')){
    var n=new Date(), p=function(x){return (x<10?'0':'')+x};
    d.value=n.getFullYear()+'-'+p(n.getMonth()+1)+'-'+p(n.getDate());
  }
  // A chip and the free-text box are one answer: picking either clears the other,
  // and switching type clears a chip that now belongs to the hidden list.
  var form=document.querySelector('form.quick'); if(!form) return;
  var text=form.querySelector('input[name=categoryText]');
  form.addEventListener('change', function(e){
    var t=e.target;
    if(t.name==='category'&&t.checked) text.value='';
    if(t.name==='type') form.querySelectorAll('input[name=category]').forEach(function(c){c.checked=false});
  });
  text.addEventListener('input', function(){
    if(text.value) form.querySelectorAll('input[name=category]').forEach(function(c){c.checked=false});
  });
  // Saved: drop ?saved= so a reload does not show the toast again.
  if(/[?&]saved=/.test(location.search)) history.replaceState(null,'',location.pathname+location.search.replace(/([?&])saved=\d+&?/,'$1').replace(/[?&]$/,''));
})();

// Only an undated nonzero opening in a ledger with history needs this warning.
for (const input of document.querySelectorAll('[data-opening-input]')) {
  const warning = input.form?.querySelector('[data-opening-warning]');
  if (!warning) continue;
  const update = () => { warning.hidden = Number(input.value.replace(/[, ]/g, '')) === 0; };
  input.addEventListener('input', update);
  update();
}
