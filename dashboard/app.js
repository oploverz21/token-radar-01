/* Token Launch Radar v1 — renders window.RADAR: sort, filter, detail, sandbox. */
(function () {
  var R = window.RADAR;
  if (!R) return;
  var rows = R.rows.slice();
  var selected = null;
  var sortKey = 'implied';
  var sortDir = -1;

  function $(id) { return document.getElementById(id); }
  function money(n) {
    if (n === null || n === undefined || !isFinite(n)) return '—';
    if (Math.abs(n) >= 1000000) return '$' + (n / 1000000).toFixed(2) + 'M';
    if (Math.abs(n) >= 1000) return '$' + (n / 1000).toFixed(1) + 'K';
    return '$' + Math.round(n);
  }
  function signed(n) {
    if (n === null || n === undefined) return '—';
    return (n > 0 ? '+' : '') + n.toFixed(1) + '%';
  }
  function pct(n) { return Math.round(n * 100) + '%'; }
  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function pill(v) {
    var cls = v === 'FARM' ? 'pill-farm' : v === 'MARGINAL' ? 'pill-marginal' : 'pill-skip';
    return '<span class="pill ' + cls + '">' + v + '</span>';
  }
  function chainList(r) { return (r.chains || []).slice(0, 2).join(', '); }

  var SORTS = {
    rank: function (a, b) { return a.rank - b.rank; },
    name: function (a, b) { return a.name < b.name ? -1 : a.name > b.name ? 1 : 0; },
    category: function (a, b) { return (a.category || '') < (b.category || '') ? -1 : 1; },
    tvl: function (a, b) { return a.tvl_usd - b.tvl_usd; },
    change: function (a, b) { return (a.change_7d || 0) - (b.change_7d || 0); },
    fitted: function (a, b) { return a.fitted_value_usd - b.fitted_value_usd; },
    odds: function (a, b) { return a.token_odds - b.token_odds; },
    implied: function (a, b) { return a.implied_value_usd - b.implied_value_usd; },
    net: function (a, b) { return a.net_value_usd - b.net_value_usd; },
    netph: function (a, b) { return a.net_per_hour_usd - b.net_per_hour_usd; },
    verdict: function (a, b) { return a.verdict < b.verdict ? -1 : 1; }
  };

  function filtered() {
    var q = ($('q').value || '').toLowerCase();
    var cat = $('cat').value;
    var ver = $('verdict').value;
    var watch = $('watch').checked;
    var out = rows.filter(function (r) {
      if (q && r.name.toLowerCase().indexOf(q) < 0 && r.slug.toLowerCase().indexOf(q) < 0) return false;
      if (cat && r.category !== cat) return false;
      if (ver && r.verdict !== ver) return false;
      if (watch && !r.watchlist) return false;
      return true;
    });
    var fn = SORTS[sortKey] || SORTS.implied;
    out.sort(function (a, b) { return fn(a, b) * sortDir; });
    return out;
  }

  function renderBoard() {
    var list = filtered();
    $('count').textContent = list.length + ' of ' + rows.length + ' rows shown';
    var html = list.map(function (r) {
      return '<tr data-slug="' + esc(r.slug) + '"' + (selected === r.slug ? ' class="sel"' : '') + '>' +
        '<td class="rank">' + r.rank + '</td>' +
        '<td><span class="nm">' + esc(r.name) + '</span><span class="sub">' + esc(r.slug) + (r.watchlist ? ' · watchlist' : '') + '</span></td>' +
        '<td>' + esc(r.category || '—') + '<span class="sub">' + esc(chainList(r)) + '</span></td>' +
        '<td class="num">' + money(r.tvl_usd) + '</td>' +
        '<td class="num">' + signed(r.change_7d) + '</td>' +
        '<td class="num">' + money(r.fitted_value_usd) + '</td>' +
        '<td class="num">' + pct(r.token_odds) + '<span class="sub">' + pct(r.odds_lo) + '–' + pct(r.odds_hi) + '</span></td>' +
        '<td class="num"><strong>' + money(r.implied_value_usd) + '</strong></td>' +
        '<td class="num">' + money(r.net_value_usd) + '</td>' +
        '<td>' + pill(r.verdict) + '</td></tr>';
    }).join('');
    $('rows').innerHTML = html || '<tr><td colspan="10">No rows match the filters.</td></tr>';
    var trs = $('rows').querySelectorAll('tr[data-slug]');
    for (var i = 0; i < trs.length; i++) {
      trs[i].addEventListener('click', function () { select(this.getAttribute('data-slug')); });
    }
  }

  function kv(label, value, sub) {
    return '<div><b>' + label + '</b><span>' + value + '</span>' + (sub ? '<small>' + sub + '</small>' : '') + '</div>';
  }

  function select(slug) {
    selected = slug;
    var r = null;
    for (var i = 0; i < rows.length; i++) if (rows[i].slug === slug) r = rows[i];
    if (!r) return;
    var steps = r.farm_steps.map(function (s) {
      return '<li>' + esc(s.text) + '</li>';
    }).join('');
    var hold = r.age_days === null ? 45 : r.age_days < 180 ? 60 : r.age_days < 365 ? 45 : 30;
    var gas = r.gas_cost_usd;
    var fees = 0.003 * r.capital_usd * (r.farm_steps.length === 9 ? 2 : 1);
    var opp = (r.capital_usd * 0.03 * hold) / 365;
    var wf = '<h3>Net waterfall — where the expected value goes</h3>' +
      '<div class="waterfall">' +
      '<div><span>Expected gross</span><span class="num">+' + money(r.expected_gross_usd) + '</span></div>' +
      '<div><span>Gas (' + r.farm_tx + ' transactions)</span><span class="num">−' + money(gas) + '</span></div>' +
      '<div><span>Bridge fee</span><span class="num">−$1</span></div>' +
      '<div><span>Swap fees</span><span class="num">−' + money(fees) + '</span></div>' +
      '<div><span>Opportunity cost (' + hold + ' days)</span><span class="num">−' + money(opp) + '</span></div>' +
      '<div class="wf-net"><span>Net value</span><span class="num">' + money(r.net_value_usd) + '</span></div>' +
      '</div>' +
      '<p class="note">Costs are the base plan’s: gas on the protocol’s first listed chain, the $1 bridge fee, 0.3% swap fees on the fee-bearing steps, and 3% annual opportunity cost on the deposit over the hold. The sandbox below re-runs this waterfall with your own deposit, pool share and hold.</p>';
    $('detailBody').innerHTML =
      '<div class="detail-head"><h3>#' + r.rank + ' ' + esc(r.name) + '</h3>' + pill(r.verdict) +
      (r.watchlist ? '<span class="pill pill-watch">watchlist</span>' : '') + '</div>' +
      '<p class="note">' + esc(r.category || 'Uncategorised') + ' · ' + esc((r.chains || []).join(', ')) +
      ' · TVL ' + money(r.tvl_usd) + ' · listed ' + esc(r.listed_at || 'unknown') + ' · age ' +
      (r.age_days === null ? 'unknown' : r.age_days + ' days') + '</p>' +
      '<div class="kv">' +
      kv('Implied value', money(r.implied_value_usd), 'range ' + money(r.implied_lo_usd) + ' – ' + money(r.implied_hi_usd)) +
      kv('Fitted value', money(r.fitted_value_usd), 'curve: log10(mcap) = ' + R.model.intercept + ' + ' + R.model.slope + ' × log10(TVL)') +
      kv('Launch odds', pct(r.token_odds), 'P10–P90 ' + pct(r.odds_lo) + '–' + pct(r.odds_hi)) +
      kv('Expected gross', money(r.expected_gross_usd), 'per farmer, 5% pool') +
      kv('Farm cost', money(r.farm_cost_usd), r.farm_tx + ' tx · ' + r.farm_hours.toFixed(1) + ' h') +
      kv('Net value', money(r.net_value_usd), money(r.net_per_hour_usd) + ' per hour') +
      kv('Break-even', money(r.break_even_usd), 'fitted value at which the plan pays for itself') +
      '</div>' + wf +
      '<h3>Farm plan — ' + r.farm_steps.length + ' steps</h3><ol class="steps">' + steps + '</ol>';
    renderBoard();
    $('dep').value = r.capital_usd;
    var age = r.age_days;
    $('hold').value = age === null ? 45 : age < 180 ? 60 : age < 365 ? 45 : 30;
    $('share').value = 5;
    runSandbox(r);
  }

  function runSandbox(r) {
    var dep = parseFloat($('dep').value);
    var share = parseFloat($('share').value) / 100;
    var hold = parseFloat($('hold').value);
    $('depVal').textContent = '$' + dep;
    $('shareVal').textContent = (share * 100).toFixed(1) + '%';
    $('holdVal').textContent = hold + ' days';
    var farmers = Math.max(100, Math.min(50000, Math.round(r.tvl_usd / 5000)));
    var gross = (r.token_odds * share * r.fitted_value_usd) / farmers;
    // Same cost recipe as the plan: gas for the plan's transactions + $1 bridge
    // fee + 0.3% swap fees on each of two fee-bearing steps + 3% annual
    // opportunity cost on the deposit over the hold.
    var cost = r.gas_cost_usd + 1 + 0.006 * dep + (dep * 0.03 * hold) / 365;
    var hours = r.farm_hours;
    var net = gross - cost;
    var nph = hours > 0 ? net / hours : net;
    var verdict = net <= 0 ? 'SKIP' : nph >= 5 ? 'FARM' : 'MARGINAL';
    $('sandboxOut').textContent = 'With a $' + dep + ' deposit, a ' + (share * 100).toFixed(1) +
      '% airdrop pool and a ' + hold + '-day hold, ' + r.name + ' expects ' + money(gross) +
      ' gross against ' + money(cost) + ' cost: net ' + money(net) + ' (' + money(nph) +
      ' per hour) — verdict ' + verdict + '. The base plan uses a $' + r.capital_usd +
      ' deposit, a 5% pool and the age-based hold.';
  }

  // Category filter options, most rows first.
  var cats = {};
  rows.forEach(function (r) { cats[r.category || 'Uncategorised'] = (cats[r.category || 'Uncategorised'] || 0) + 1; });
  Object.keys(cats).sort(function (a, b) { return cats[b] - cats[a]; }).forEach(function (c) {
    var o = document.createElement('option');
    o.value = c === 'Uncategorised' ? '' : c;
    o.textContent = c + ' (' + cats[c] + ')';
    if (c !== 'Uncategorised') $('cat').appendChild(o);
  });

  // Live-token table.
  $('liveRows').innerHTML = R.live.map(function (p) {
    return '<tr><td><strong>' + esc(p.name) + '</strong><span class="sub">' + esc(p.slug) + '</span></td>' +
      '<td>' + esc(p.category || '—') + '</td>' +
      '<td class="num">' + money(p.tvl_usd) + '</td>' +
      '<td class="num">' + money(p.mcap_usd) + '</td>' +
      '<td class="num">' + signed(p.change_7d) + '</td></tr>';
  }).join('');

  ['q', 'cat', 'verdict', 'watch'].forEach(function (id) {
    $(id).addEventListener('input', renderBoard);
    $(id).addEventListener('change', renderBoard);
  });
  $('sort').addEventListener('change', function () {
    sortKey = $('sort').value;
    sortDir = -1;
    renderBoard();
  });
  var heads = document.querySelectorAll('th[data-sort]');
  for (var h = 0; h < heads.length; h++) {
    heads[h].addEventListener('click', function () {
      var k = this.getAttribute('data-sort');
      if (sortKey === k) { sortDir = -sortDir; } else { sortKey = k; sortDir = (k === 'name' || k === 'category' || k === 'verdict') ? 1 : -1; }
      var sel = $('sort');
      if (sel.querySelector('option[value="' + k + '"]')) sel.value = k;
      renderBoard();
    });
  }
  ['dep', 'share', 'hold'].forEach(function (id) {
    $(id).addEventListener('input', function () {
      var r = null;
      for (var i = 0; i < rows.length; i++) if (rows[i].slug === selected) r = rows[i];
      if (r) runSandbox(r);
    });
  });

  // Deep links for screenshots and sharing: ?shot=board | detail&slug=… |
  // filter&verdict=…&sort=… | sandbox, or the same after a #.
  // (Fragments alone blank the headless screenshot tool, so the query form
  // is the one the screenshots use.)
  function applyHash() {
    var h = (location.hash || '').replace(/^#/, '');
    var q = new URLSearchParams(location.search || '');
    var kind = null;
    var arg1 = null;
    var arg2 = null;
    if (q.get('shot')) {
      kind = q.get('shot');
      arg1 = q.get('slug') || q.get('verdict') || null;
      arg2 = q.get('sort') || null;
    } else if (h) {
      var parts = h.split('/');
      kind = parts[0];
      arg1 = parts[1] || null;
      arg2 = parts[2] || null;
    }
    if (!kind) return;
    if (kind === 'detail' && arg1) {
      select(decodeURIComponent(arg1));
      var d = $('detail');
      if (d && d.scrollIntoView) d.scrollIntoView();
    } else if (kind === 'filter') {
      if (arg1) $('verdict').value = decodeURIComponent(arg1);
      if (arg2) {
        sortKey = decodeURIComponent(arg2);
        var sel = $('sort');
        if (sel.querySelector('option[value="' + sortKey + '"]')) sel.value = sortKey;
      }
      renderBoard();
      var b = $('board');
      if (b && b.scrollIntoView) b.scrollIntoView();
    } else if (kind === 'sandbox') {
      var s = $('sandbox');
      if (s && s.scrollIntoView) s.scrollIntoView();
    } else if (kind === 'board') {
      var bb = $('board');
      if (bb && bb.scrollIntoView) bb.scrollIntoView();
    }
  }

  renderBoard();
  select(rows[0].slug);
  applyHash();
})();
