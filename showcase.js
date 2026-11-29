// All In Ascent — the community showcase (showcase.html; classic script).
//
// Lists every approved player-made card from the generated index
// (showcase/index.js → window.AIA_SHOWCASE, built by engine/build-showcase.js
// from showcase/*/*.json) with the board's own card renderer, and adds any of
// them to this browser's workshop (project-store.js addFromShowcase). Adding
// a card switches Project Mode on, so it joins local games and is shared with
// online tables. The engine compiles and words every card; this page only lays
// them out.

(function () {
  'use strict';
  const E = window.AscentEngine;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = (id) => document.getElementById(id);

  const index = window.AIA_SHOWCASE || { cards: [] };
  const cards = Array.isArray(index.cards) ? index.cards : [];
  let kind = 'all';

  function preview(entry, compiled) {
    if (!compiled.ok) {
      const p = document.createElement('p');
      p.className = 'pm-note';
      p.textContent = `This card does not work with rules engine ${E.ENGINE_VERSION_STRING}: ${compiled.errors[0].message}`;
      return p;
    }
    const v = compiled.value;
    if (entry.kind === 'character') return AIACards.climber(v.key, v);
    if (entry.kind === 'route') return AIACards.route(v, { area: v.area, grit: E.routeGritValue(E.GRIT_RULES, v) });
    return AIACards.gear(v, { currency: 'grit', price: v.gritCost });
  }

  function render() {
    const host = $('cards');
    host.innerHTML = '';
    const rows = cards.filter(c => kind === 'all' || c.kind === kind);
    $('count').textContent = `${rows.length} card${rows.length === 1 ? '' : 's'}`;
    $('empty').hidden = rows.length > 0;
    for (const entry of rows) {
      const compiled = E.compileCard(entry.kind, entry.definition);
      const item = document.createElement('article');
      item.className = 'rv-item paper';
      item.dataset.testid = 'showcase-card';
      item.dataset.kind = entry.kind;
      item.dataset.id = entry.id;
      const left = document.createElement('div');
      left.appendChild(preview(entry, compiled));
      const body = document.createElement('div');
      const added = window.AscentWorkshop && AscentWorkshop.hasFromShowcase(entry);
      const description = entry.definition && entry.definition.description;
      body.innerHTML = `
        <h3>${esc(entry.name)} <span class="aia-chip aia-chip--ink">${esc(E.KIND_LABELS[entry.kind] || entry.kind)}</span></h3>
        <dl>
          <dt>Made by</dt><dd data-testid="author">${esc(entry.author || 'anonymous')}</dd>
          ${entry.approvedAt ? `<dt>Added</dt><dd>${esc(entry.approvedAt)}</dd>` : ''}
        </dl>
        ${description ? `<p class="rv-rules">${esc(description)}</p>` : ''}
        <p class="rv-rules" data-testid="summary">${esc(compiled.ok ? E.cardSummary(entry.kind, compiled.value) : '')}</p>
        <div class="rv-actions">
          <button class="btn ${added ? 'btn--ghost' : 'btn--lime'}" type="button" data-add ${compiled.ok ? '' : 'disabled'}>${added ? 'In your workshop ✓' : 'Add to my workshop'}</button>
        </div>`;
      item.append(left, body);
      host.appendChild(item);
    }
  }

  function banner(html) {
    $('banner').innerHTML = html ? `<p class="pm-status is-ok" role="status">${html}</p>` : '';
  }

  function onClick(e) {
    const btn = e.target.closest('button[data-add]');
    if (!btn) return;
    const item = btn.closest('[data-testid="showcase-card"]');
    const entry = cards.find(c => c.kind === item.dataset.kind && c.id === item.dataset.id);
    if (!entry) return;
    AscentWorkshop.addFromShowcase(entry);
    // Workshop cards only play with Project Mode on.
    if (window.AscentFlags && !AscentFlags.isOn('projectMode')) AscentFlags.set('projectMode', true);
    banner(`<b>${esc(entry.name)}</b> is in your workshop. <a href="index.html">Start a local game</a> or <a href="online.html">join an online table</a> to play it, or <a href="project.html">open the workshop</a>.`);
    render();
  }

  function onFilter(e) {
    const btn = e.target.closest('.sc-filter');
    if (!btn) return;
    kind = btn.dataset.kind;
    for (const b of document.querySelectorAll('.sc-filter')) b.setAttribute('aria-pressed', String(b === btn));
    render();
  }

  function boot() {
    if (window.AIAArt && AIAArt.mount) AIAArt.mount();
    document.querySelector('.rv-toolbar').addEventListener('click', onFilter);
    $('cards').addEventListener('click', onClick);
    render();
  }

  window.AscentShowcase = { get cards() { return cards; } };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
