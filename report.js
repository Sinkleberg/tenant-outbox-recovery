'use strict';

const data = window.outboxEvidence;
const { controls, checkpoint, final } = data;
const { inbox, outbox, deliveries, effects } = final;
const set = (id, value) => { document.getElementById(id).textContent = String(value); };
const title = word => word[0].toUpperCase() + word.slice(1);
const isEvent = target => row => row.tenant === target.tenant && row.event_id === target.event_id;
const event = { tenant: 'harbor', event_id: 'evt-0007' };
const harborBefore = checkpoint.beforeRedrive.outbox.find(isEvent(event));
const harborAfter = outbox.find(isEvent(event));
const ridgeHeld = outbox.filter(row => row.tenant === 'ridge' && row.state === 'blocked');
const ridgeMatches = JSON.stringify(checkpoint.otherTenantBefore) === JSON.stringify(checkpoint.otherTenantAfter);
const duplicates = deliveries.filter(row => row.outcome === 'duplicate').length;
const harborEffects = effects.filter(isEvent(event)).length;

set('transition', title(harborBefore.state) + ' → ' + title(harborAfter.state));
set('effect-note', harborEffects + ' adjustment for ' + deliveries.filter(isEvent(event)).length + ' deliveries');
set('accepted', inbox.length);
set('deliveries', deliveries.length);
set('effects', effects.length);
set('duplicates', duplicates);
set('crash', 'The process exited before replying. After restart, the retry returned HTTP ' + controls.retryStatus + ' and the original receipt.');
set('isolation', controls.queued + ' event queued. Concurrent workers received one lease and one empty response.');
set('ridge', 'Before and after records ' + (ridgeMatches ? 'matched' : 'differed') + '. ' + ridgeHeld.length + ' Ridge event remained blocked.');
set('oracle-note', 'Python checked both SQLite databases by tenant and event. SKU ' + outbox[0].sku +
  ' ended at ' + final.inventory.map(row => title(row.tenant) + ' ' + row.units).join(' and ') + ' units.');
set('control-note', 'Negative controls rejected a changed payload, stale lease and cross-tenant settlement. An injected outbox write failure rolled back the matching inbox insert.');

function filter(tenant) {
  const rows = outbox.filter(row => tenant === 'all' || row.tenant === tenant);
  const table = document.getElementById('event-rows');
  table.replaceChildren(...rows.map(row => {
    const tr = document.createElement('tr');
    const attemptCount = deliveries.filter(isEvent(row)).length;
    const effect = effects.find(isEvent(row));
    const signed = effect ? (effect.delta > 0 ? '+' + effect.delta : '−' + Math.abs(effect.delta)) : '0';
    const values = [title(row.tenant), row.event_id, row.sku, attemptCount, signed + ' units'];
    for (const value of values) {
      const cell = tr.insertCell();
      cell.textContent = value;
    }
    const state = document.createElement('span');
    state.classList.add('state', row.state);
    state.textContent = title(row.state);
    tr.insertCell().append(state);
    return tr;
  }));
  document.querySelectorAll('.filters button').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.tenant === tenant));
  });
  set('filter-status', rows.length + ' events shown');
}
document.querySelectorAll('.filters button').forEach(button => {
  button.addEventListener('click', () => filter(button.dataset.tenant));
});
filter('all');
