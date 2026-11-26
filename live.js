/* Master Data Audit Log — live read from Odoo, in the browser.
 *
 * READ-ONLY. Goes through the FG Stock service (the same one the FG Stock
 * screens call), using its taxonomy route and its read-only query console:
 *
 *   GET  /api/taxonomy     segment / family / group / subgroup lists
 *   POST /api/sql/run      SELECT only
 *
 * What Odoo really records about master data:
 *   - mail_tracking_value   every tracked field change on a product
 *                           (old value, new value, when, which Odoo user)
 *   - product_template      create_date / create_uid  -> "Created"
 *   - product_*_master,     only create_date and write_date — Odoo keeps
 *     product_category      no old/new value for these records
 *   - stock_quant           where a product's stock sits. A change carries no
 *                           location of its own in Odoo, so "Location" here is
 *                           the company holding most of that product's stock.
 *
 * Odoo does NOT record who asked for a change. Each change is linked to one
 * of the One View users in MDA_REQUESTERS by a fixed rule so the
 * "Requested by" column has realistic names. That link is NOT real.
 *
 * The service only answers browsers on origins it knows (One View itself,
 * localhost:5173). Opened as a file, the page cannot read live and keeps the
 * snapshot in data.js. The service key is typed in by the user and never
 * stored in these files.
 */
(function () {
  'use strict';

  var BASE = 'https://fgbackend.appasamy.com';
  var DAYS = 365;
  var PAGE = 2000;
  var LEVELS = ['Segment', 'Category', 'Family', 'Group', 'Subgroup', 'Product'];
  // Odoo field -> it moves a product within the hierarchy
  var MOVE_FIELDS = ['segment_id', 'categ_id', 'family_id', 'group_id', 'sub_categ_id'];
  var SENSITIVE_FIELDS = MOVE_FIELDS.concat(['list_price', 'standard_price', 'uom_id', 'uom_po_id',
    'taxes_id', 'supplier_taxes_id', 'l10n_in_hsn_code']);
  var MASTERS = [ // [level, table, name column]
    ['Segment', 'product_segment_master', 'name'],
    ['Category', 'product_category', 'complete_name'],
    ['Family', 'product_family_master', 'name'],
    ['Group', 'product_group_master', 'name'],
    ['Subgroup', 'product_sub_group_master', 'name']
  ];
  var NO_STOCK = '(no stock held anywhere)';
  var NO_LOCATION = '(not tied to a location)';
  var SINCE = "now() - interval '" + DAYS + " days'";

  function call(key, path, body) {
    return fetch(BASE + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'X-API-Key': key, 'Content-Type': 'application/json' } : { 'X-API-Key': key },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (res) {
      if (res.status === 401 || res.status === 403) throw new Error('The service refused the key (' + res.status + ').');
      if (!res.ok) {
        return res.text().then(function (t) { throw new Error('The service answered ' + res.status + ': ' + t.slice(0, 200)); });
      }
      return res.json();
    });
  }

  // One SELECT through the Odoo query console -> { rows: [objects], more }
  function odoo(key, sql) {
    return call(key, '/api/sql/run', { sql: sql, limit: PAGE }).then(function (out) {
      var names = out.columns.map(function (c) { return c.name; });
      var rows = out.rows.map(function (r) {
        var o = {};
        names.forEach(function (n, i) { o[n] = r[i]; });
        return o;
      });
      return { rows: rows, more: out.truncated || rows.length >= out.limit };
    });
  }

  // Keyset paging: sqlAfter(lastId) must ORDER BY id ascending.
  function odooAll(key, sqlAfter) {
    var all = [];
    function next(last) {
      return odoo(key, sqlAfter(last)).then(function (page) {
        all = all.concat(page.rows);
        if (!page.rows.length || !page.more) return all;
        return next(page.rows[page.rows.length - 1].id);
      });
    }
    return next(0);
  }

  // Odoo stores UTC without a zone; make that explicit.
  function iso(ts) { return String(ts).replace(' ', 'T').slice(0, 19) + 'Z'; }

  function value(row, side) {
    var t = row.ttype, v;
    if (t === 'float' || t === 'monetary') {
      v = row[side + '_float'];
      return v === null ? '—' : String(Math.round(v * 1e6) / 1e6);
    }
    if (t === 'boolean') return row[side + '_integer'] ? 'Yes' : 'No';
    if (t === 'integer') {
      v = row[side + '_integer'];
      return v === null ? '—' : String(v);
    }
    if (t === 'date' || t === 'datetime') return String(row[side + '_datetime'] || '—').slice(0, 16);
    v = row[side + '_char'] || row[side + '_text'];
    return v === null || v === undefined || v === '' ? '—' : v;
  }

  function productSql(where, after) {
    return "select t.id, t.name->>'en_US' as name, t.default_code, t.create_date, t.active, " +
      's.name as segment, c.complete_name as category, fa.name as family, ' +
      'g.name as grp, sg.name as subgroup, cp.name as creator ' +
      'from product_template t ' +
      'left join product_segment_master s on s.id = t.segment_id ' +
      'left join product_category c on c.id = t.categ_id ' +
      'left join product_family_master fa on fa.id = t.family_id ' +
      'left join product_group_master g on g.id = t.group_id ' +
      'left join product_sub_group_master sg on sg.id = t.sub_categ_id ' +
      'left join res_users cu on cu.id = t.create_uid ' +
      'left join res_partner cp on cp.id = cu.partner_id ' +
      'where ' + where + ' and t.id > ' + after + ' order by t.id';
  }

  // One row per product: the company whose internal locations hold most of it.
  function locationSql(where) {
    return 'select distinct on (z.id) z.id, z.company from (' +
      'select t.id, c.name as company, sum(q.quantity) as qty ' +
      'from product_template t ' +
      'join product_product pp on pp.product_tmpl_id = t.id ' +
      'join stock_quant q on q.product_id = pp.id and q.quantity > 0 ' +
      "join stock_location l on l.id = q.location_id and l.usage = 'internal' " +
      'join res_company c on c.id = q.company_id ' +
      'where ' + where + ' group by t.id, c.name) z order by z.id, z.qty desc';
  }
  function shortLocation(company) {
    return String(company)
      .replace(/^Appasamy Associates Private Limited - /, '')
      .replace(/^Appasamy Ocular Devices? \(P\) (Limited|Ltd) - /, 'AOD ')
      .replace(/^AI OPTICS PRIVATE LIMITED$/, 'AI Optics');
  }

  function pathOf(p) {
    return [p.segment || '(no segment)', p.category || '(no category)', p.family || '(no family)',
      p.grp || '(no group)', p.subgroup || '(no subgroup)', p.name || '(unnamed product ' + p.id + ')'];
  }

  /* fetchAll(key, say) -> Promise of the same object data.js holds.
   * say(text) is called with a short progress line at each step. */
  function fetchAll(key, say) {
    var requesters = window.MDA_REQUESTERS || [];
    if (!requesters.length) return Promise.reject(new Error('requesters.js is missing or empty.'));
    var tracked, created, products = {}, categories = {}, locations = {}, masterRows = [], taxonomy;

    say('Reading tracked field changes…');
    return odooAll(key, function (after) {
      return 'select v.id, m.id as msg, m.date, m.model, m.res_id, f.name as fname, ' +
        "f.field_description->>'en_US' as flabel, f.ttype, " +
        'v.old_value_char, v.new_value_char, v.old_value_float, v.new_value_float, ' +
        'v.old_value_integer, v.new_value_integer, ' +
        'left(v.old_value_text, 200) as old_value_text, left(v.new_value_text, 200) as new_value_text, ' +
        'v.old_value_datetime, v.new_value_datetime, p.name as author ' +
        'from mail_tracking_value v ' +
        'join mail_message m on m.id = v.mail_message_id ' +
        'left join ir_model_fields f on f.id = v.field_id ' +
        'left join res_partner p on p.id = m.author_id ' +
        "where m.model in ('product.template', 'product.category') " +
        'and m.date >= ' + SINCE + ' and v.id > ' + after + ' order by v.id';
    }).then(function (rows) {
      tracked = rows;
      say('Reading products created in the last ' + DAYS + ' days…');
      return odooAll(key, function (after) { return productSql('t.create_date >= ' + SINCE, after); });
    }).then(function (rows) {
      created = rows;
      rows.forEach(function (p) { products[p.id] = p; });
      // products that were edited but created before the window
      var missing = {};
      tracked.forEach(function (r) { if (r.model === 'product.template' && !products[r.res_id]) missing[r.res_id] = 1; });
      var ids = Object.keys(missing), chunks = [];
      for (var i = 0; i < ids.length; i += 500) chunks.push(ids.slice(i, i + 500));
      return chunks.reduce(function (chain, chunk) {
        return chain.then(function () {
          return odoo(key, productSql('t.id in (' + chunk.join(',') + ')', 0)).then(function (page) {
            page.rows.forEach(function (p) { products[p.id] = p; });
          });
        });
      }, Promise.resolve());
    }).then(function () {
      var catIds = {};
      tracked.forEach(function (r) { if (r.model === 'product.category') catIds[r.res_id] = 1; });
      var ids = Object.keys(catIds);
      if (!ids.length) return null;
      return odoo(key, 'select id, complete_name from product_category where id in (' + ids.join(',') + ')').then(function (page) {
        page.rows.forEach(function (r) { categories[r.id] = r.complete_name; });
      });
    }).then(function () {
      say('Reading where each product is stocked…');
      function keep(rows) { rows.forEach(function (r) { locations[r.id] = shortLocation(r.company); }); }
      return odooAll(key, function (after) {
        return locationSql('t.create_date >= ' + SINCE + ' and t.id > ' + after);
      }).then(function (rows) {
        keep(rows);
        // edited products created before the window
        var ids = [], seen = {};
        tracked.forEach(function (r) {
          if (r.model === 'product.template' && !locations[r.res_id] && !seen[r.res_id]) { seen[r.res_id] = 1; ids.push(r.res_id); }
        });
        var chunks = [];
        for (var i = 0; i < ids.length; i += 500) chunks.push(ids.slice(i, i + 500));
        return chunks.reduce(function (chain, chunk) {
          return chain.then(function () {
            return odoo(key, locationSql('t.id in (' + chunk.join(',') + ')')).then(function (page) { keep(page.rows); });
          });
        }, Promise.resolve());
      });
    }).then(function () {
      say('Reading segment, category, family, group and subgroup records…');
      return MASTERS.reduce(function (chain, m) {
        return chain.then(function () {
          return odoo(key,
            'select x.id, x.' + m[2] + ' as name, x.create_date, x.write_date, cp.name as creator, wp.name as writer ' +
            'from ' + m[1] + ' x ' +
            'left join res_users cu on cu.id = x.create_uid left join res_partner cp on cp.id = cu.partner_id ' +
            'left join res_users wu on wu.id = x.write_uid left join res_partner wp on wp.id = wu.partner_id ' +
            'where x.create_date >= ' + SINCE + ' or x.write_date >= ' + SINCE
          ).then(function (page) {
            page.rows.forEach(function (x) { masterRows.push({ level: m[0], table: m[1], x: x }); });
          });
        });
      }, Promise.resolve());
    }).then(function () {
      return call(key, '/api/taxonomy');
    }).then(function (t) {
      taxonomy = t;
      say('Putting it together…');
      var events = [];

      created.forEach(function (p) {
        events.push({ ts: iso(p.create_date), save: 'new-' + p.id, master: 'Product', path: pathOf(p),
          code: p.default_code || '', field: 'New product', oldV: '—', newV: p.name || '',
          type: 'Created', sensitive: false, it: p.creator || '(unknown)',
          loc: locations[p.id] || NO_STOCK });
      });

      tracked.forEach(function (r) {
        var ev = { ts: iso(r.date), save: 'msg-' + r.msg,
          field: r.flabel || r.fname || '(field removed)',
          oldV: value(r, 'old_value'), newV: value(r, 'new_value'),
          sensitive: SENSITIVE_FIELDS.indexOf(r.fname) !== -1 || String(r.fname || '').indexOf('account') !== -1,
          move: MOVE_FIELDS.indexOf(r.fname) !== -1,
          it: r.author || '(unknown)' };
        ev.type = r.fname === 'active' && ev.newV === 'No' ? 'Archived' : 'Updated';
        if (r.model === 'product.template') {
          var p = products[r.res_id];
          if (!p) return; // product deleted since
          ev.master = 'Product'; ev.path = pathOf(p); ev.code = p.default_code || '';
          ev.loc = locations[p.id] || NO_STOCK;
        } else {
          ev.master = 'Category'; ev.path = []; ev.code = ''; ev.loc = NO_LOCATION;
          ev.rec = categories[r.res_id] || 'Category #' + r.res_id;
        }
        events.push(ev);
      });

      // hierarchy master records: Odoo keeps dates only, no old/new
      var cutoff = Date.now() - DAYS * 864e5;
      masterRows.forEach(function (m) {
        var x = m.x, made = new Date(iso(x.create_date)), wrote = new Date(iso(x.write_date));
        function base(extra) {
          var o = { master: m.level, path: [], code: '', rec: x.name || '(unnamed)', sensitive: false, loc: NO_LOCATION };
          for (var k in extra) o[k] = extra[k];
          return o;
        }
        if (made.getTime() >= cutoff) {
          events.push(base({ ts: iso(x.create_date), save: m.table + '-new-' + x.id,
            field: 'New ' + m.level.toLowerCase(), oldV: '—', newV: x.name || '',
            type: 'Created', it: x.creator || '(unknown)' }));
        }
        if (wrote.getTime() >= cutoff && wrote - made > 60000) {
          events.push(base({ ts: iso(x.write_date), save: m.table + '-upd-' + x.id,
            field: 'Record edited (last edit only)', oldV: 'not recorded by Odoo', newV: 'not recorded by Odoo',
            type: 'Updated', it: x.writer || '(unknown)' }));
        }
      });

      // the sample requester link: one requester per save, by a fixed rule
      var saves = {};
      events.forEach(function (e) { saves[e.save] = 1; });
      Object.keys(saves).sort().forEach(function (s, i) { saves[s] = requesters[i * 7919 % requesters.length]; });
      events.forEach(function (e) {
        var who = saves[e.save];
        e.by = who.name; e.dept = who.dept; e.title = who.title;
      });

      events.sort(function (a, b) { return a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0; });

      var counts = {};
      taxonomy.levels.forEach(function (lv) { counts[lv] = taxonomy.options[lv].length; });
      return {
        generatedAt: new Date().toISOString().slice(0, 19) + 'Z',
        days: DAYS,
        levels: LEVELS,
        masterCounts: counts,
        productCount: taxonomy.product_count,
        taxonomy: taxonomy,
        events: events
      };
    });
  }

  window.MDA_live = { fetchAll: fetchAll, base: BASE };
})();
