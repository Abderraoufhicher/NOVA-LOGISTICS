import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { messages, LOCALES, DEFAULT_LOCALE, translate } from '../src/i18n.js';
import { MODULES, GROUPS, REPORT_NAMES, ROLES, VIEWS, CONTRACT_RESOURCES } from '../src/modules.js';

test('all locales have identical, complete key sets (550+)', () => {
  const reference = Object.keys(messages.en).sort();
  assert.ok(reference.length >= 550, `expected 550+ keys, got ${reference.length}`);
  for (const loc of LOCALES) {
    assert.deepEqual(Object.keys(messages[loc]).sort(), reference, `locale ${loc} key parity`);
    for (const [key, value] of Object.entries(messages[loc])) {
      assert.equal(typeof value, 'string', `${loc}.${key} is a string`);
      assert.ok(value.trim().length > 0, `${loc}.${key} is non-empty`);
    }
  }
});
test('default locale is Arabic and translate falls back safely', () => {
  assert.equal(DEFAULT_LOCALE, 'ar');
  assert.equal(translate('ar', 'dashboard'), messages.ar.dashboard);
  assert.equal(translate('fr', 'dashboard'), messages.fr.dashboard);
  assert.equal(translate('xx', 'dashboard'), messages.en.dashboard);
});
test('Arabic and French are actually translated, not copies of English', () => {
  const keys = Object.keys(messages.en);
  for (const loc of ['ar', 'fr']) {
    const same = keys.filter((k) => messages[loc][k] === messages.en[k]);
    assert.ok(same.length / keys.length < 0.08, `${loc}: ${same.length} untranslated: ${same.join(',')}`);
  }
});
test('contract resources all present (27 generic + documents/approvals/users)', () => {
  const expected = ['branches', 'departments', 'customers', 'suppliers', 'contracts',
    'pricing_agreements', 'shipments', 'packages', 'transport_orders', 'vehicles',
    'maintenance_records', 'fuel_records', 'drivers', 'routes', 'trips', 'warehouses',
    'stock_movements', 'rate_cards', 'quotes', 'forwarding_records', 'deliveries',
    'returns', 'costs', 'billing_records', 'incidents', 'claims', 'notifications'];
  assert.deepEqual([...CONTRACT_RESOURCES].sort(), [...expected].sort());
  for (const r of ['documents', 'approvals', 'users']) assert.ok(MODULES[r], r);
});
test('every module, group, field, option, role, report and view has a label', () => {
  const required = [];
  for (const r of Object.keys(MODULES)) required.push(`module_${r}`);
  for (const g of GROUPS) required.push(`group_${g.id}`);
  for (const mod of Object.values(MODULES)) {
    for (const f of mod.fields) {
      required.push(`field_${f.name}`);
      for (const o of f.options || []) {
        required.push(f.name === 'status' ? `status_${o}` : f.name === 'role' ? `role_${o}` : `opt_${o}`);
      }
    }
  }
  for (const r of ROLES) required.push(`role_${r}`);
  for (const r of REPORT_NAMES) required.push(`report_${r.replace(/-/g, '_')}`);
  for (const v of VIEWS) required.push(`view_${v.replace(/-/g, '_')}`, `view_${v.replace(/-/g, '_')}_sub`);
  const missing = [...new Set(required)].filter((k) => !(k in messages.en));
  assert.deepEqual(missing, [], `missing i18n keys: ${missing.join(', ')}`);
});
test("every static t('key') used in App.jsx exists", () => {
  const src = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  const used = new Set();
  for (const m of src.matchAll(/\bt\('([A-Za-z0-9_]+)'\)/g)) used.add(m[1]);
  for (const m of src.matchAll(/label: '([A-Za-z0-9_]+)'/g)) used.add(m[1]);
  const missing = [...used].filter((k) => !(k in messages.en));
  assert.deepEqual(missing, [], `missing i18n keys used in App.jsx: ${missing.join(', ')}`);
});
test('no live GPS / customs claims in copy', () => {
  const src = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  assert.ok(!/live (gps|tracking map)/i.test(src.replace(/gpsNote/g, '')));
  assert.ok(messages.en.a4.includes('not claimed'));
});
