/* Master Data Audit Log — prototype.
 *
 * Reads window.MDA_DATA from data.js — a snapshot of Odoo's change history.
 * (live.js, kept in this folder but not loaded by the page, is what produced it.)
 * There is no sample data in this file: if data.js is missing the page says so.
 *
 * Event shape (built in live.js):
 *   { ts, save, master: 'Segment'|'Category'|'Family'|'Group'|'Subgroup'|'Product',
 *     path: [segment, category, family, group, subgroup, product]  (products only;
 *           empty for a change to a segment/category/family/group/subgroup record,
 *           because those masters have no parent link in Odoo),
 *     rec (name of a non-product record), code, field, oldV, newV,
 *     type: 'Created'|'Updated'|'Archived', sensitive, move,
 *     loc — the company holding most of that product's stock (real; a change
 *           has no location of its own in Odoo),
 *     it  — the Odoo user who made the change (real; kept for the CSV only),
 *     by, dept, title — a One View user standing in as requester (NOT real) }
 *
 * Slice and dice: the five product levels are NOT a tree in Odoo (a group name
 * sits under many families), so they work like the Stock Now filters — each
 * level filters on its own and the others narrow to what is left. "Slice by"
 * picks the one dimension the pie, the stacked trend and the breakdown table
 * are cut by; clicking a slice or a row filters to it and moves on to the next
 * open level.
 */
(function () {
  'use strict';

  var DATA = window.MDA_DATA;
  var $ = function (id) { return document.getElementById(id); };

  if (!DATA || !DATA.events) {
    $('page').innerHTML = '<div class="card error-state"><h2>No data to show</h2>' +
      '<p>data.js was not found next to this page, or it is empty. ' +
      'Put data.js back in this folder and reload.</p></div>';
    return;
  }

  var LEVELS = DATA.levels;
  var LEAF = LEVELS.length - 1;
  var SERIES = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4'];
  var OTHER = '#9aa3b2';
  var MISSING = '#cfd5df';           // "(no segment)" and friends: a gap, not a category
  var NAVY = '#132d5e';
  var MASTER_ROW = 'Hierarchy records (segment, category, family, group, subgroup)';
  var PAGE_SIZE = 15;      // rows per page in the breakdown table
  var LOG_LIMIT = 20;      // newest changes shown in the change log
  var LOG_RENAMES = 6;     // of those, rows kept for the latest name changes

  // Everything the view can be cut by. L0…L5 are the product levels.
  var DIMS = LEVELS.map(function (label, i) {
    return { id: 'L' + i, label: label, level: i, get: function (e) { return e.path.length ? e.path[i] : MASTER_ROW; } };
  }).concat([
    { id: 'loc', label: 'Location', get: function (e) { return e.loc; } },
    { id: 'field', label: 'Field', get: function (e) { return e.field; } },
    { id: 'type', label: 'Change type', get: function (e) { return e.type; } }
  ]);
  function dim(id) { for (var i = 0; i < DIMS.length; i++) if (DIMS[i].id === id) return DIMS[i]; }

  function dayStart(d) { var x = new Date(d); x.setHours(0, 0, 0, 0); return x; }

  var NOW, EVENTS, colourCache;
  function prepare() {
    NOW = new Date(DATA.generatedAt);
    colourCache = {};
    EVENTS = DATA.events.map(function (e) {
      e.ts = new Date(e.ts);
      e.name = e.path.length ? e.path[LEAF] : e.rec;
      e.key = e.master + '>' + (e.path.length ? e.path.join('>') : e.rec);
      e.hay = (e.path.join(' ') + ' ' + (e.rec || '') + ' ' + e.code + ' ' + e.field + ' ' + e.by + ' ' + e.loc +
        ' ' + e.oldV + ' ' + e.newV).toLowerCase();
      return e;
    });
  }
  prepare();

  var DAY = 864e5;
  function dataEnd() { return dayStart(NOW).getTime() + DAY; }       // end of the last day in the data
  function blank(range) {
    range = range || { from: dataEnd() - 30 * DAY, to: dataEnd() };
    return { from: range.from, to: range.to, segs: [], sel: [null, null, null, null, null, null], by: 'L0', across: 'time',
      master: '', loc: '', type: '', field: '', q: '', page: 1, bpage: 1 };
  }
  function days() { return Math.round((state.to - state.from) / DAY); }
  var state = blank();

  var state = blank();

  /* ── Helpers ─────────────────────────────────────────────── */

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(n) { return Number(n).toLocaleString('en-IN'); }
  function fmtDate(d) { return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }); }
  function fmtTime(d) { return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); }
  function fmtShort(d) { return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }); }
  function pct(n, d) { return d ? Math.round(n / d * 100) : 0; }
  function isGap(key) { return key.charAt(0) === '('; }   // "(no segment)", "(no stock held anywhere)" …
  function ymd(ms) { var d = new Date(ms); return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  // Products with no segment are a gap in the data, not a segment: wherever a
  // card is cut by segment they are left out.
  function withSegment(list, d) {
    return d.id === 'L0' ? list.filter(function (e) { return !isGap(d.get(e)); }) : list;
  }
  function byName(a, b) { return isGap(a) - isGap(b) || (a.toLowerCase() < b.toLowerCase() ? -1 : 1); }

  // from/to window of the selected dates; offset 1 = the same length of time just before it
  function periodWindow(offset) {
    var span = state.to - state.from;
    return [state.from - offset * span, state.to - offset * span];
  }

  // skip = id of one filter to leave out, so a control can show what else is on offer
  function matches(e, skip) {
    var productFilter = false, i;
    if (skip !== 'L0' && state.segs.length) {
      productFilter = true;
      if (state.segs.indexOf(e.path[0]) === -1) return false;
    }
    for (i = 1; i <= LEAF; i++) {
      if (skip === 'L' + i || !state.sel[i]) continue;
      productFilter = true;
      if (e.path[i] !== state.sel[i]) return false;
    }
    if (productFilter && !e.path.length) return false;
    if (state.master && e.master !== state.master) return false;
    if (skip !== 'loc' && state.loc && e.loc !== state.loc) return false;
    if (skip !== 'type' && state.type && e.type !== state.type) return false;
    if (skip !== 'field' && state.field && e.field !== state.field) return false;
    if (state.q && e.hay.indexOf(state.q) === -1) return false;
    return true;
  }
  function scoped(opts) {
    opts = opts || {};
    var w = periodWindow(opts.previous ? 1 : 0);
    return EVENTS.filter(function (e) {
      var t = e.ts.getTime();
      return t >= w[0] && t < w[1] && matches(e, opts.skip);
    });
  }

  // [{key, n}] sorted by count, largest first
  function countBy(list, keyFn) {
    var map = {}, order = [];
    list.forEach(function (e) {
      var k = keyFn(e);
      if (!(k in map)) { map[k] = 0; order.push(k); }
      map[k]++;
    });
    return order.map(function (k) { return { key: k, n: map[k] }; })
      .sort(function (a, b) { return b.n - a.n || (a.key < b.key ? -1 : 1); });
  }
  function distinct(list, keyFn) {
    var seen = {}, n = 0;
    list.forEach(function (e) { var k = keyFn(e); if (!seen[k]) { seen[k] = 1; n++; } });
    return n;
  }

  // Colour follows the entity: slots are handed out once per dimension, by size
  // across the whole data set, so no filter ever repaints a slice.
  function colours(d) {
    if (colourCache[d.id]) return colourCache[d.id];
    var map = {}, slot = 0;
    if (d.id === 'type') {
      map = { Created: SERIES[2], Updated: SERIES[0], Archived: OTHER };
    } else {
      countBy(EVENTS, d.get).forEach(function (p) {
        map[p.key] = p.key === MASTER_ROW ? NAVY : isGap(p.key) ? MISSING : slot < SERIES.length ? SERIES[slot++] : OTHER;
      });
    }
    return (colourCache[d.id] = map);
  }

  // The slices the pie and the stacked trend share: every value holding a
  // colour of its own, the rest folded into one.
  function slices(list, d) {
    var col = colours(d);
    var parts = countBy(list, d.get);
    var shown = parts.filter(function (p) { return col[p.key] && col[p.key] !== OTHER; });
    var rest = parts.filter(function (p) { return !col[p.key] || col[p.key] === OTHER; });
    if (rest.length === 1) { shown = parts; rest = []; }
    shown.forEach(function (p) { p.colour = col[p.key] || OTHER; });
    if (rest.length) {
      var keys = {};
      rest.forEach(function (p) { keys[p.key] = 1; });
      shown.push({ key: 'Remaining ' + rest.length + ' (listed in the table below)', colour: OTHER, folded: keys,
        n: rest.reduce(function (a, p) { return a + p.n; }, 0) });
    }
    return shown;
  }

  /* ── Filtering by click ──────────────────────────────────── */

  // First product level that is not pinned to a single value yet.
  function nextOpenLevel() {
    if (state.segs.length !== 1) return 'L0';
    for (var i = 1; i <= LEAF; i++) if (!state.sel[i]) return 'L' + i;
    return 'type';
  }
  function pick(dimId, key) {
    var d = dim(dimId);
    if (d.level === 0) state.segs = [key];
    else if (d.level) state.sel[d.level] = key;
    else state[dimId] = key;
    state.by = nextOpenLevel();
  }
  function clear(what) {
    if (what.indexOf('seg:') === 0) state.segs = state.segs.filter(function (s) { return s !== what.slice(4); });
    else if (what.charAt(0) === 'L') state.sel[Number(what.slice(1))] = null;
    else if (what === 'q') { state.q = ''; $('f-search').value = ''; }
    else state[what] = '';
  }

  /* ── Render ──────────────────────────────────────────────── */

  function render() {
    var list = scoped();
    renderControls();
    renderCrumbs();
    renderKpis(list);
    renderSliceBar();
    renderDonut(list);
    renderTrend(list);
    renderFields();
    renderMatrix(list);
    renderBreakdown(list);
    renderLog(list);
  }

  function renderControls() {
    Array.prototype.forEach.call($('period').children, function (b) {
      var on = state.to === dataEnd() && days() === Number(b.dataset.days);
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on);
    });
    $('f-from').value = ymd(state.from);
    $('f-to').value = ymd(state.to - DAY);
    $('f-type').value = state.type;
    $('f-master').value = state.master;

    var locs = countBy(scoped({ skip: 'loc' }), function (e) { return e.loc; }).sort(function (a, b) { return byName(a.key, b.key); });
    if (state.loc && !locs.some(function (o) { return o.key === state.loc; })) locs.unshift({ key: state.loc, n: 0 });
    $('f-loc').innerHTML = '<option value="">All locations (' + locs.length + ')</option>' +
      locs.map(function (o) { return '<option value="' + esc(o.key) + '">' + esc(o.key) + ' (' + num(o.n) + ')</option>'; }).join('');
    $('f-loc').value = state.loc;

    // segment chips: every segment always in the same place, count = what is on offer
    var offer = {}, col = colours(dim('L0'));
    countBy(scoped({ skip: 'L0' }).filter(function (e) { return e.path.length; }), function (e) { return e.path[0]; })
      .forEach(function (p) { offer[p.key] = p.n; });
    var all = Object.keys(col).filter(function (k) { return k !== MASTER_ROW; }).sort(byName);
    var named = all.filter(function (k) { return !isGap(k); });
    var onlyNamed = state.segs.length === named.length && named.every(function (k) { return state.segs.indexOf(k) !== -1; });
    $('seg-chips').innerHTML =
      '<button type="button" class="chip' + (state.segs.length ? '' : ' on') + '" data-act="segs" data-key="" aria-pressed="' + !state.segs.length + '">All segments</button>' +
      named.map(function (k) {
        var on = state.segs.indexOf(k) !== -1;
        return '<button type="button" class="chip' + (on ? ' on' : '') + (offer[k] ? '' : ' zero') + '" data-act="seg" data-key="' + esc(k) + '" aria-pressed="' + on + '">' +
          '<span class="sw" style="background:' + col[k] + '"></span>' + esc(k) + '<span class="n">' + num(offer[k] || 0) + '</span></button>';
      }).join('') +
      (onlyNamed ? '' : '<button type="button" class="chip link" data-act="segs" data-key="named">Only products that have a segment</button>');

    // category / family / group / subgroup: each lists what the other filters leave
    for (var i = 1; i < LEAF; i++) {
      var plural = ['', 'categories', 'families', 'groups', 'subgroups'][i];
      var opts = countBy(scoped({ skip: 'L' + i }).filter(function (e) { return e.path.length; }), DIMS[i].get)
        .sort(function (a, b) { return byName(a.key, b.key); });
      if (state.sel[i] && !opts.some(function (o) { return o.key === state.sel[i]; })) opts.unshift({ key: state.sel[i], n: 0 });
      var el = $('f-lvl-' + i);
      el.innerHTML = '<option value="">All ' + plural + ' (' + opts.length + ')</option>' +
        opts.map(function (o) { return '<option value="' + esc(o.key) + '">' + esc(o.key) + ' (' + num(o.n) + ')</option>'; }).join('');
      el.value = state.sel[i] || '';
    }
  }

  // Every filter that is switched on, each with its own ×.
  function renderCrumbs() {
    var chips = [];
    function chip(what, label, value) {
      chips.push('<span class="on-chip"><small>' + label + '</small>' + esc(value) +
        '<button type="button" data-act="clear" data-what="' + esc(what) + '" aria-label="Remove ' + esc(label + ' ' + value) + '">×</button></span>');
    }
    state.segs.forEach(function (s) { chip('seg:' + s, 'Segment', s); });
    for (var i = 1; i <= LEAF; i++) if (state.sel[i]) chip('L' + i, LEVELS[i], state.sel[i]);
    if (state.master) chip('master', 'Master', state.master);
    if (state.loc) chip('loc', 'Location', state.loc);
    if (state.type) chip('type', 'Type', state.type);
    if (state.field) chip('field', 'Field', state.field);
    if (state.q) chip('q', 'Search', state.q);
    $('crumbs').innerHTML = chips.length
      ? chips.join('') + '<button type="button" data-act="clear-all">Clear all</button>'
      : '<span class="none">No filters on — showing every change between the two dates.</span>';
  }

  function renderKpis(list) {
    var prev = scoped({ previous: true }).length;
    var total = list.length;
    var delta;
    if (state.from - (state.to - state.from) < dataEnd() - DATA.days * DAY) {
      // the data set does not reach back far enough to hold a whole earlier period
      delta = 'No earlier period to compare with';
    } else if (prev) {
      var d = Math.round((total - prev) / prev * 100);
      delta = '<span class="delta">' + (d > 0 ? '▲ ' : d < 0 ? '▼ ' : '') + Math.abs(d) + '%</span> vs the ' + days() + ' days before (' + num(prev) + ')';
    } else {
      delta = 'Nothing in the ' + days() + ' days before';
    }
    var created = list.filter(function (e) { return e.type === 'Created' && e.master === 'Product'; }).length;
    var edits = list.filter(function (e) { return e.type !== 'Created'; });
    var sens = list.filter(function (e) { return e.sensitive; }).length;
    var locs = countBy(list.filter(function (e) { return !isGap(e.loc); }), function (e) { return e.loc; });
    var perDay = total / Math.max(days(), 1);

    $('kpis').innerHTML =
      kpi('', 'Changes logged', total, delta + '<br>about ' + (perDay >= 10 ? num(Math.round(perDay)) : perDay.toFixed(1)) + ' a day') +
      kpi('cyan', 'New products created', created, pct(created, total) + '% of everything logged here') +
      kpi('', 'Edits to existing records', edits.length, 'across ' + num(distinct(edits, function (e) { return e.key; })) + ' records') +
      kpi('gold', 'Sensitive-field edits', sens, 'price, unit, tax, HSN, accounts, or a move in the hierarchy') +
      kpi('', 'Locations with changes', locs.length,
        locs.length ? esc(locs[0].key) + ' leads with ' + num(locs[0].n) : 'None of these products is stocked anywhere');
  }
  function kpi(cls, label, value, note) {
    return '<div class="kpi ' + cls + '"><div class="kpi-label">' + label + '</div>' +
      '<div class="kpi-value">' + num(value) + '</div>' +
      '<div class="kpi-note">' + note + '</div></div>';
  }

  function renderSliceBar() {
    $('slice').innerHTML = DIMS.map(function (d, i) {
      var on = d.id === state.by;
      return (i === LEVELS.length ? '<span class="pill-gap"></span>' : '') +
        '<button type="button" class="pill' + (on ? ' on' : '') + '" data-act="slice" data-key="' + d.id + '" aria-pressed="' + on + '">' + d.label + '</button>';
    }).join('');
  }

  function renderDonut(list) {
    var d = dim(state.by);
    var title = 'Changes by ' + d.label.toLowerCase();
    $('donut-title').textContent = title;
    $('donut-sub').textContent = 'Click a slice or a name to filter to it';
    list = withSegment(list, d);
    if (d.id === 'L0') {
      $('donut-sub').textContent = 'Products that have a segment. Click a slice or a name to filter to it';
    }
    if (!list.length) { $('donut').innerHTML = empty(); return; }

    var total = list.length, a0 = -Math.PI / 2, R = 88, r = 54, c = 95, svg = '', legend = '';
    slices(list, d).forEach(function (p) {
      var sweep = Math.min(p.n / total * Math.PI * 2, Math.PI * 2 - 0.0001);
      var a1 = a0 + sweep, big = sweep > Math.PI ? 1 : 0;
      var path = 'M' + pt(c, R, a0) + 'A' + R + ' ' + R + ' 0 ' + big + ' 1 ' + pt(c, R, a1) +
              'L' + pt(c, r, a1) + 'A' + r + ' ' + r + ' 0 ' + big + ' 0 ' + pt(c, r, a0) + 'Z';
      var click = !p.folded && p.key !== MASTER_ROW;
      var hook = click ? ' data-act="pick" data-dim="' + d.id + '" data-key="' + esc(p.key) + '"' : '';
      svg += '<path d="' + path + '" fill="' + p.colour + '" data-tip="' + esc(p.key) + '" data-tip-val="' + num(p.n) + ' changes · ' + pct(p.n, total) + '%"' +
        (click ? ' class="click"' : '') + hook + '/>';
      var inner = '<span class="sw" style="background:' + p.colour + '"></span><span class="name" title="' + esc(p.key) + '">' + esc(p.key) +
        '</span><span class="num">' + num(p.n) + '</span><span class="pct">' + pct(p.n, total) + '%</span>';
      legend += click ? '<button type="button"' + hook + '>' + inner + '</button>' : '<div>' + inner + '</div>';
      a0 = a1;
    });
    $('donut').innerHTML =
      '<svg viewBox="0 0 190 190" role="img" aria-label="' + esc(title) + '">' + svg +
      '<text class="donut-total" x="95" y="97" text-anchor="middle">' + num(total) + '</text>' +
      '<text class="donut-cap" x="95" y="114" text-anchor="middle">changes</text></svg>' +
      '<div class="legend">' + legend + '</div>';
  }
  function pt(c, rad, a) { return (c + rad * Math.cos(a)).toFixed(2) + ' ' + (c + rad * Math.sin(a)).toFixed(2) + ' '; }

  // Columns stacked by the same slices, in the same colours, as the pie beside it.
  function renderTrend(list) {
    var d = dim(state.by);
    var step = days() > 62 ? 7 : 1;
    var n = Math.max(1, Math.ceil(days() / step));
    var w = periodWindow(0);
    list = withSegment(list, d);
    var parts = slices(list, d);
    var slot = {};      // key -> index into parts
    parts.forEach(function (p, i) {
      if (p.folded) Object.keys(p.folded).forEach(function (k) { slot[k] = i; });
      else slot[p.key] = i;
    });
    var buckets = [];
    for (var i = 0; i < n; i++) {
      var from = w[1] - (n - i) * step * 864e5;
      buckets.push({ from: from, to: from + step * 864e5, n: 0, parts: parts.map(function () { return 0; }) });
    }
    list.forEach(function (e) {
      var idx = Math.floor((e.ts.getTime() - buckets[0].from) / (step * 864e5));
      if (idx < 0 || idx >= n) return;
      buckets[idx].n++;
      buckets[idx].parts[slot[d.get(e)]]++;
    });
    $('trend-sub').textContent = (step === 7 ? 'Per week' : 'Per day') + ', split by ' + d.label.toLowerCase();
    if (!list.length) { $('trend').innerHTML = empty(); return; }

    var max = Math.max.apply(null, buckets.map(function (b) { return b.n; }));
    var top = niceMax(max);
    var W = 560, H = 210, L = 40, Rm = 8, T = 10, B = 26;
    var pw = W - L - Rm, ph = H - T - B, bw = pw / n;
    var colW = Math.min(28, Math.max(2, bw - 2));
    var svg = '';
    [0, top / 2, top].forEach(function (v) {
      var y = T + ph - v / top * ph;
      svg += '<line class="grid" x1="' + L + '" x2="' + (W - Rm) + '" y1="' + y + '" y2="' + y + '"/>' +
        '<text class="axis" x="' + (L - 6) + '" y="' + (y + 4) + '" text-anchor="end">' + num(v) + '</text>';
    });
    buckets.forEach(function (b, i) {
      var x = L + i * bw, y = T + ph;
      var label = step === 7
        ? fmtShort(new Date(b.from)) + ' – ' + fmtShort(new Date(b.to - 864e5))
        : fmtDate(new Date(b.from));
      // tooltip names the biggest few slices in this column
      var mix = parts.map(function (p, k) { return { key: p.folded ? 'Remaining' : p.key, n: b.parts[k] }; })
        .filter(function (m) { return m.n; }).sort(function (a, c) { return c.n - a.n; }).slice(0, 4)
        .map(function (m) { return m.key + ' ' + num(m.n); }).join(' · ');
      svg += '<g class="b" data-tip="' + esc(label) + '" data-tip-val="' + num(b.n) + (b.n === 1 ? ' change' : ' changes') + (mix ? ' — ' + esc(mix) : '') + '">' +
        '<rect class="hit" x="' + x + '" y="' + T + '" width="' + bw + '" height="' + ph + '"/>';
      b.parts.forEach(function (v, k) {
        if (!v) return;
        var h = v / top * ph;
        y -= h;
        // 1px of surface between stacked pieces
        svg += '<rect x="' + (x + (bw - colW) / 2) + '" y="' + y + '" width="' + colW + '" height="' + Math.max(h - 1, 1) + '" fill="' + parts[k].colour + '"/>';
      });
      svg += '</g>';
    });
    // a few date labels only — first, middle, last
    [0, Math.floor((n - 1) / 2), n - 1].forEach(function (i, k) {
      var anchor = k === 0 ? 'start' : k === 2 ? 'end' : 'middle';
      var x = k === 0 ? L : k === 2 ? W - Rm : L + (i + 0.5) * bw;
      svg += '<text class="axis" x="' + x + '" y="' + (H - 8) + '" text-anchor="' + anchor + '">' + fmtShort(new Date(buckets[i].from)) + '</text>';
    });
    $('trend').innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Changes over time">' + svg + '</svg>';
  }
  function niceMax(v) {
    var steps = [4, 10, 20, 40, 60, 80, 100, 150, 200, 300, 400, 600, 800, 1000, 1500, 2000, 3000, 4000, 6000, 8000, 10000];
    for (var i = 0; i < steps.length; i++) if (v <= steps[i]) return steps[i];
    return Math.ceil(v / 5000) * 5000;
  }

  // The two bar charts each ignore their own filter, so the other values stay
  // visible for comparison and the chosen one is marked.
  function bars(target, parts, total, act, chosen, unit) {
    if (!parts.length) { $(target).innerHTML = empty(); return; }
    var max = parts[0].n;
    $(target).innerHTML = parts.map(function (p) {
      var cls = chosen ? (p.key === chosen ? ' on' : ' dim') : '';
      return '<button type="button" class="hbar' + cls + '" data-act="' + act + '" data-key="' + esc(p.key) + '"' +
        ' aria-pressed="' + (p.key === chosen) + '" data-tip="' + esc(p.key) + '" data-tip-val="' + num(p.n) + ' ' + unit + ' · ' + pct(p.n, total) + '%">' +
        '<span class="name">' + esc(p.key) + '</span>' +
        '<span class="track"><span class="fill" style="width:' + (p.n / max * 100) + '%;display:block"></span></span>' +
        '<span class="num">' + num(p.n) + '</span></button>';
    }).join('');
  }
  function renderFields() {
    var edits = scoped({ skip: 'field' }).filter(function (e) { return e.type !== 'Created'; });
    if (!edits.length) {
      $('by-field').innerHTML = '<div class="empty">No edits to existing records in this view — only new records.</div>';
      return;
    }
    bars('by-field', countBy(edits, function (e) { return e.field; }).slice(0, 8), edits.length, 'field', state.field, 'edits');
  }

  function renderBreakdown(list) {
    var d = dim(state.by);
    var product = state.sel[LEAF];
    var html = '';
    if (product) {
      // One product is pinned: show what it is above its breakdown.
      var all = EVENTS.filter(function (e) { return e.path.length && e.path[LEAF] === product; });
      if (all.length) {
        html = '<dl class="profile">' +
          '<div><dt>Product</dt><dd>' + esc(product) + '</dd></div>' +
          '<div><dt>Internal reference</dt><dd class="mono">' + esc(all[0].code || '—') + '</dd></div>' +
          '<div><dt>Changes, last ' + DATA.days + ' days</dt><dd>' + num(all.length) + '</dd></div>' +
          '<div><dt>Last changed</dt><dd>' + fmtDate(all[0].ts) + '</dd></div>' +
          '</dl>';
      }
    }
    list = withSegment(list, d);
    $('drill-title').textContent = 'Breakdown by ' + d.label.toLowerCase();
    $('drill-sub').textContent = coverage(d, list) + 'Click a row to filter to it.';
    if (!list.length) { $('drill').innerHTML = html + empty(); return; }

    var groups = {};
    list.forEach(function (e) {
      var key = d.get(e);
      var g = groups[key] = groups[key] || { n: 0, created: 0, sens: 0, last: e.ts };
      g.n++;
      if (e.type === 'Created') g.created++;
      if (e.sensitive) g.sens++;
      if (e.ts > g.last) g.last = e.ts;
    });
    var rows = Object.keys(groups).map(function (k) { groups[k].key = k; return groups[k]; })
      .sort(function (a, b) { return b.n - a.n; });
    var max = rows[0].n, col = colours(d);
    var pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    if (state.bpage > pages) state.bpage = pages;
    var start = (state.bpage - 1) * PAGE_SIZE;

    $('drill').innerHTML = html + '<div class="table-scroll"><table><thead><tr>' +
      '<th>' + d.label + '</th><th style="width:30%">Changes</th>' +
      '<th class="r">Share</th><th class="r">New</th><th class="r">Edits</th><th class="r">Sensitive</th><th>Last change</th><th></th></tr></thead><tbody>' +
      rows.slice(start, start + PAGE_SIZE).map(function (g) {
        var fixed = g.key === MASTER_ROW;
        return (fixed ? '<tr>' : '<tr class="drill-row" tabindex="0" data-act="pick" data-dim="' + d.id + '" data-key="' + esc(g.key) + '">') +
          '<td><span class="dot" style="background:' + (col[g.key] || OTHER) + '"></span>' + esc(g.key) +
            (fixed ? '<div class="sub">Not tied to any one product — use the Master filter to list them</div>' : '') + '</td>' +
          '<td><div class="mini"><div class="track"><div class="fill" style="width:' + (g.n / max * 100) + '%"></div></div><span class="num">' + num(g.n) + '</span></div></td>' +
          '<td class="r">' + pct(g.n, list.length) + '%</td>' +
          '<td class="r">' + num(g.created) + '</td>' +
          '<td class="r">' + num(g.n - g.created) + '</td>' +
          '<td class="r">' + num(g.sens) + '</td>' +
          '<td class="nowrap">' + fmtDate(g.last) + '</td>' +
          '<td class="r chev">' + (fixed ? '' : '›') + '</td></tr>';
      }).join('') + '</tbody></table></div>' +
      (pages > 1 ? '<div class="pager">' + pager('bpage', state.bpage, pages, start, Math.min(PAGE_SIZE, rows.length - start), rows.length) + '</div>' : '');
  }

  // "12 of 39 families had changes" — how widely the change is spread, against the full list from FG Stock
  function coverage(d, list) {
    var tax = DATA.taxonomy || window.MDA_TAXONOMY;
    var level = { L0: 'segment', L2: 'family', L3: 'group', L4: 'subgroup' }[d.id];
    if (!tax || !level || !tax.options[level]) return '';
    var touched = distinct(list.filter(function (e) { return e.path.length && !isGap(e.path[d.level]); }), d.get);
    var plural = { segment: 'segments', family: 'families', group: 'groups', subgroup: 'subgroups' }[level];
    return num(touched) + ' of ' + num(tax.options[level].length) + ' ' + plural + ' had changes between these dates. ';
  }
  function pager(act, page, pages, start, shown, total) {
    return '<span>' + num(start + 1) + '–' + num(start + shown) + ' of ' + num(total) + '</span>' +
      '<button type="button" data-act="' + act + '" data-p="' + (page - 1) + '"' + (page <= 1 ? ' disabled' : '') + '>Previous</button>' +
      '<button type="button" data-act="' + act + '" data-p="' + (page + 1) + '"' + (page >= pages ? ' disabled' : '') + '>Next</button>';
  }

  /* The cross-table: the slice dimension down the side, time (or another
   * dimension) across the top, one cell per pair. Darker = more changes. */
  var ACROSS = [['time', 'Time'], ['type', 'Change type'], ['loc', 'Location'], ['L0', 'Segment']];
  function timeColumns() {
    var w = periodWindow(0), cols = [], t, d;
    if (days() > 62) {                       // calendar months
      d = new Date(w[0]); d.setDate(1); d.setHours(0, 0, 0, 0);
      while (d.getTime() < w[1]) {
        t = d.getTime();
        d = new Date(d.getFullYear(), d.getMonth() + 1, 1);
        cols.push({ from: t, to: d.getTime(), label: new Date(t).toLocaleDateString('en-GB', { month: 'short', year: '2-digit' }) });
      }
    } else {                                 // weeks, or days for two weeks or less
      var step = days() > 14 ? 7 : 1, n = Math.max(1, Math.ceil(days() / step));
      for (var i = 0; i < n; i++) {
        t = w[1] - (n - i) * step * DAY;
        cols.push({ from: t, to: t + step * DAY, label: fmtShort(new Date(t)) });
      }
    }
    return cols;
  }
  function renderMatrix(list) {
    var d = dim(state.by);
    var across = state.across === d.id ? 'time' : state.across;
    $('across').innerHTML = ACROSS.map(function (a) {
      var on = a[0] === across, same = a[0] === d.id;
      return '<button type="button" class="pill' + (on ? ' on' : '') + '" data-act="across" data-key="' + a[0] + '" aria-pressed="' + on + '"' + (same ? ' disabled' : '') + '>' + a[1] + '</button>';
    }).join('');
    list = withSegment(list, d);
    if (across !== 'time') list = withSegment(list, dim(across));
    $('matrix-title').textContent = 'How much is changing — ' + d.label.toLowerCase() + ' by ' + (across === 'time' ? 'time' : dim(across).label.toLowerCase());
    if (!list.length) { $('matrix').innerHTML = empty(); return; }

    var rowParts = countBy(list, d.get), rowIndex = {}, rows = rowParts.slice(0, 12).map(function (p) { return p.key; });
    rows.forEach(function (k, i) { rowIndex[k] = i; });
    if (rowParts.length > 12) rows.push('All others (' + (rowParts.length - 12) + ')');

    var cols, colOf;
    if (across === 'time') {
      var tc = timeColumns();
      cols = tc.map(function (c) { return c.label; });
      colOf = function (e) {
        var t = e.ts.getTime();
        for (var i = 0; i < tc.length; i++) if (t >= tc[i].from && t < tc[i].to) return i;
        return -1;
      };
    } else {
      var ad = dim(across), colParts = countBy(list, ad.get), colIndex = {};
      cols = colParts.slice(0, 8).map(function (p) { return p.key; });
      cols.forEach(function (k, i) { colIndex[k] = i; });
      if (colParts.length > 8) cols.push('Others (' + (colParts.length - 8) + ')');
      colOf = function (e) { var k = ad.get(e); return k in colIndex ? colIndex[k] : cols.length - 1; };
    }

    var grid = rows.map(function () { return cols.map(function () { return 0; }); });
    var colTotal = cols.map(function () { return 0; }), max = 0;
    list.forEach(function (e) {
      var k = d.get(e), r = k in rowIndex ? rowIndex[k] : rows.length - 1, c = colOf(e);
      if (c < 0) return;
      grid[r][c]++;
      colTotal[c]++;
      if (grid[r][c] > max) max = grid[r][c];
    });

    $('matrix').innerHTML = '<table class="matrix"><thead><tr><th>' + d.label + '</th>' +
      cols.map(function (c) { return '<th class="r" title="' + esc(c) + '">' + esc(c) + '</th>'; }).join('') +
      '<th class="r">Total</th></tr></thead><tbody>' +
      rows.map(function (k, r) {
        var total = grid[r].reduce(function (a, v) { return a + v; }, 0);
        return '<tr><th scope="row" title="' + esc(k) + '">' + esc(k) + '</th>' +
          grid[r].map(function (v, c) {
            if (!v) return '<td class="cell zero">·</td>';
            // square-root scale, so one huge cell does not wash out the rest
            var a = 0.10 + 0.80 * Math.sqrt(v / max);
            return '<td class="cell' + (a > 0.5 ? ' dark' : '') + '" style="background:rgba(42,79,159,' + a.toFixed(2) + ')"' +
              ' data-tip="' + esc(k) + ' · ' + esc(cols[c]) + '" data-tip-val="' + num(v) + (v === 1 ? ' change' : ' changes') + '">' + num(v) + '</td>';
          }).join('') + '<td class="r total">' + num(total) + '</td></tr>';
      }).join('') +
      '<tr class="totals"><th scope="row">Total</th>' + colTotal.map(function (v) { return '<td class="r">' + num(v) + '</td>'; }).join('') +
      '<td class="r total">' + num(list.length) + '</td></tr></tbody></table>';
  }

  function renderLog(list) {
    // The log is a glance at the newest few, not a list to page through:
    // narrow with the filters to see others, or download the CSV for all of them.
    // New records far outnumber renames, so the newest few would be all new
    // products: a few rows are kept for the latest name changes in the view.
    var renamed = list.filter(function (e) { return e.field === 'Name'; }).slice(0, LOG_RENAMES);
    var rows = list.filter(function (e) { return renamed.indexOf(e) === -1; })
      .slice(0, LOG_LIMIT - renamed.length).concat(renamed)
      .sort(function (a, b) { return b.ts - a.ts; });
    var kept = renamed.filter(function (e) { return list.indexOf(e) >= LOG_LIMIT; }).length;
    var w = periodWindow(0);
    $('log-sub').textContent = (list.length > LOG_LIMIT
      ? (kept ? 'The latest ' + (LOG_LIMIT - kept) + ' changes and the latest ' + kept +
          (kept === 1 ? ' name change' : ' name changes') + ', of ' + num(list.length) + ' changes'
        : 'The latest ' + LOG_LIMIT + ' of ' + num(list.length) + ' changes')
      : num(list.length) + (list.length === 1 ? ' change' : ' changes')) + ', ' +
      fmtDate(new Date(w[0])) + ' to ' + fmtDate(new Date(w[1] - 864e5)) + ', newest first';

    if (!rows.length) {
      $('log').innerHTML = empty();
      $('pager').innerHTML = '';
      return;
    }
    $('log').innerHTML = '<table><thead><tr>' +
      '<th>When</th><th>Record</th><th>What changed</th><th>Type</th><th>Location</th>' +
      '<th>Requested by <span class="tag tag-sample">sample link</span></th>' +
      '</tr></thead><tbody>' +
      rows.map(function (e) {
        var product = e.master === 'Product';
        var rename = e.field === 'Name';
        return '<tr>' +
          '<td class="nowrap">' + fmtDate(e.ts) + '<div class="sub">' + fmtTime(e.ts) + '</div></td>' +
          '<td>' + (rename ? '<span class="old">' + esc(e.oldV) + '</span><br><span class="new">' + esc(e.newV) + '</span>' : esc(e.name)) +
            ' <span class="tag tag-' + (product ? 'plain' : 'hier') + '">' + e.master + '</span>' +
            '<div class="sub">' + (e.code ? '<span class="mono">' + esc(e.code) + '</span> · ' : '') +
            esc(product ? e.path.slice(isGap(e.path[0]) ? 1 : 0, LEAF).join(' › ') : e.master + ' master record') + '</div></td>' +
          '<td>' + (rename ? 'Name changed' : esc(e.field) +
            '<div><span class="old">' + esc(e.oldV) + '</span><span class="arrow">→</span><span class="new">' + esc(e.newV) + '</span></div>') + '</td>' +
          '<td><span class="tag tag-' + e.type.toLowerCase() + '">' + e.type + '</span></td>' +
          '<td>' + esc(e.loc) + '</td>' +
          '<td>' + esc(e.by) + '<div class="sub">' + esc(e.dept) + (e.title ? ' · ' + esc(e.title) : '') + '</div></td></tr>';
      }).join('') + '</tbody></table>';

    $('pager').innerHTML = list.length > LOG_LIMIT
      ? '<span>Use the filters above to narrow down, or Download CSV for all ' + num(list.length) + '.</span>' : '';
  }

  function empty() { return '<div class="empty">No changes match this view. Widen the period or clear a filter.</div>'; }

  /* ── CSV ─────────────────────────────────────────────────── */

  function exportCsv() {
    var head = ['Date', 'Time', 'Master'].concat(LEVELS, ['Record', 'Internal reference', 'Field',
      'Old value', 'New value', 'Type', 'Sensitive', 'Location (where the product is stocked)', 'Changed by (Odoo user)',
      'Requested by (SAMPLE LINK - not from Odoo)', 'Requester department']);
    var lines = [head].concat(scoped().map(function (e) {
      var path = LEVELS.map(function (l, i) { return e.path[i] || ''; });
      return [fmtDate(e.ts), fmtTime(e.ts), e.master].concat(path, [e.name, e.code, e.field, e.oldV, e.newV, e.type,
        e.sensitive ? 'Yes' : 'No', e.loc, e.it, e.by, e.dept]);
    })).map(function (row) {
      return row.map(function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; }).join(',');
    });
    var blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'master-data-audit-' + DATA.generatedAt.slice(0, 10) + '.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
  }

  /* ── Events ──────────────────────────────────────────────── */

  function act(el) {
    var a = el.dataset.act, key = el.dataset.key;
    if (a === 'pick') pick(el.dataset.dim, key);
    else if (a === 'slice') state.by = key;
    else if (a === 'seg') {
      // chips add to or drop from the selection — that is how segments are compared
      var at = state.segs.indexOf(key);
      if (at === -1) state.segs = state.segs.concat(key); else state.segs.splice(at, 1);
    }
    else if (a === 'segs') {
      state.segs = key === 'named'
        ? Object.keys(colours(dim('L0'))).filter(function (k) { return k !== MASTER_ROW && !isGap(k); })
        : [];
    }
    else if (a === 'loc' || a === 'field') state[a] = state[a] === key ? '' : key;
    else if (a === 'across') { state.across = key; renderMatrix(scoped()); return; }
    else if (a === 'bpage') { state.bpage = Number(el.dataset.p); renderBreakdown(scoped()); return; }
    else if (a === 'clear') clear(el.dataset.what);
    else if (a === 'clear-all') { state = blank(state); $('f-search').value = ''; }
    else return;
    state.page = 1;
    state.bpage = 1;
    hideTip();
    render();
  }

  document.addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-act]');
    if (el) act(el);
  });
  document.addEventListener('keydown', function (ev) {
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches('tr[data-act]')) {
      ev.preventDefault();
      act(ev.target);
    }
  });

  $('period').addEventListener('click', function (ev) {
    var b = ev.target.closest('button');
    if (!b) return;
    state.to = dataEnd();
    state.from = state.to - Number(b.dataset.days) * DAY;
    state.page = state.bpage = 1;
    render();
  });
  // From / To: any two dates inside the data. A reversed pair is swapped, not refused.
  function onDate() {
    var f = $('f-from').value, t = $('f-to').value;
    if (!f || !t) return;
    var from = new Date(f + 'T00:00:00').getTime(), to = new Date(t + 'T00:00:00').getTime();
    if (from > to) { var x = from; from = to; to = x; }
    state.from = from;
    state.to = to + DAY;
    state.page = state.bpage = 1;
    render();
  }
  $('f-from').addEventListener('change', onDate);
  $('f-to').addEventListener('change', onDate);
  function onSelect(id, apply) {
    $(id).addEventListener('change', function () { apply(this.value); state.page = state.bpage = 1; render(); });
  }
  onSelect('f-loc', function (v) { state.loc = v; });
  onSelect('f-type', function (v) { state.type = v; });
  onSelect('f-master', function (v) { state.master = v; });
  [1, 2, 3, 4].forEach(function (i) {
    onSelect('f-lvl-' + i, function (v) { state.sel[i] = v || null; });
  });
  var searchTimer;
  $('f-search').addEventListener('input', function () {
    var v = this.value.trim().toLowerCase();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () { state.q = v; state.page = state.bpage = 1; render(); }, 150);
  });
  $('reset').addEventListener('click', function () {
    state = blank();
    $('f-search').value = '';
    render();
  });
  $('export').addEventListener('click', exportCsv);

  // one tooltip for every chart mark
  var tip = $('tip');
  function hideTip() { tip.hidden = true; }
  document.addEventListener('mousemove', function (ev) {
    var el = ev.target.closest && ev.target.closest('[data-tip]');
    if (!el) { hideTip(); return; }
    tip.innerHTML = '<b>' + esc(el.dataset.tip) + '</b>' + esc(el.dataset.tipVal || '');
    tip.hidden = false;
    var x = ev.clientX + 14, y = ev.clientY + 14;
    if (x + tip.offsetWidth > window.innerWidth - 8) x = ev.clientX - tip.offsetWidth - 14;
    if (y + tip.offsetHeight > window.innerHeight - 8) y = ev.clientY - tip.offsetHeight - 14;
    tip.style.left = x + 'px';
    tip.style.top = y + 'px';
  });

  /* ── Start ───────────────────────────────────────────────── */

  // everything that depends on which data set is loaded
  function describe() {
    $('f-master').innerHTML = '<option value="">All masters</option>' +
      LEVELS.map(function (l) { return '<option>' + l + '</option>'; }).join('');
    $('f-from').min = $('f-to').min = ymd(dataEnd() - DATA.days * DAY);
    $('f-from').max = $('f-to').max = ymd(dataEnd() - DAY);
    $('foot').textContent = 'This is representative data.';
  }

  describe();
  render();
})();
