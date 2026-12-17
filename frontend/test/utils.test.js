import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  asArray, chargeableWeightKg, countBy, deliveryStats, estimateFreight, fmtMoney,
  fmtPercent, groupBy, isExpired, isExpiringSoon, profitability, slugify, sumBy,
  toCsv, volumetricWeightKg,
} from '../src/utils.js';
import { normalizeRole, canAccessView, canWrite, dashboardKind } from '../src/modules.js';
import { kindForStatus, extractToken, identityLaunchUrl } from '../src/api.js';

test('volumetric and chargeable weight', () => {
  assert.equal(volumetricWeightKg({ length_cm: 100, width_cm: 50, height_cm: 40 }), 40);
  assert.equal(volumetricWeightKg({ length_cm: 100, width_cm: 50, height_cm: 40, quantity: 2 }), 80);
  assert.equal(volumetricWeightKg({}), 0);
  assert.equal(chargeableWeightKg(30, 40), 40);
  assert.equal(chargeableWeightKg(55, 40), 55);
});
test('freight estimate uses greater of weight/volume and min charge', () => {
  const card = { base_rate: 20, rate_per_kg: 2, rate_per_cbm: 100, min_charge: 50 };
  assert.equal(estimateFreight(card, { weight_kg: 40, volume_cbm: 0.2 }), 100);
  assert.equal(estimateFreight(card, { weight_kg: 10, volume_cbm: 1 }), 120);
  assert.equal(estimateFreight(card, { weight_kg: 1, volume_cbm: 0 }), 50);
});
test('profitability and margin', () => {
  assert.deepEqual(profitability(1000, 700), { revenue: 1000, costs: 700, profit: 300, margin: 0.3 });
  assert.equal(profitability(0, 50).margin, 0);
  assert.equal(profitability(500, 650).profit, -150);
});
test('delivery stats incl on-time sample', () => {
  const s = deliveryStats([
    { status: 'delivered', delivered_at: '2026-01-02T10:00:00Z', scheduled_at: '2026-01-02T12:00:00Z' },
    { status: 'delivered', delivered_at: '2026-01-03T10:00:00Z', scheduled_at: '2026-01-02T12:00:00Z' },
    { status: 'failed' }, { status: 'pending' },
  ]);
  assert.equal(s.total, 4); assert.equal(s.delivered, 2); assert.equal(s.failed, 1);
  assert.equal(s.successRate, 0.5); assert.equal(s.onTimeRate, 0.5);
  assert.equal(deliveryStats([]).onTimeRate, null);
});
test('grouping, sums, arrays, csv, slug', () => {
  const rows = [{ status: 'a', amount: 1.005 }, { status: 'b', amount: 2 }, { status: 'a', amount: 3 }];
  assert.deepEqual(countBy(rows, 'status'), [{ label: 'a', value: 2 }, { label: 'b', value: 1 }]);
  assert.equal(sumBy(rows, 'amount'), 6.01);
  assert.equal(groupBy(rows, 'status', ['b', 'a'])[0].name, 'b');
  assert.deepEqual(asArray({ items: [1] }), [1]);
  assert.deepEqual(asArray({ events: [2] }), [2]);
  assert.deepEqual(asArray(null), []);
  assert.equal(toCsv([{ a: 'x,y' }], ['a']), 'a\n"x,y"');
  assert.equal(slugify('Acme Logistics LLC'), 'acme-logistics-llc');
});
test('expiry helpers', () => {
  const today = new Date('2026-01-01T00:00:00Z');
  assert.equal(isExpiringSoon('2026-01-20', 30, today), true);
  assert.equal(isExpiringSoon('2026-03-01', 30, today), false);
  assert.equal(isExpired('2025-12-31', today), true);
  assert.equal(isExpired(null, today), false);
});
test('Intl formatting per locale', () => {
  assert.ok(fmtMoney('en', 1234.5, 'USD').includes('1,234.50'));
  assert.ok(fmtMoney('ar', 100, 'AED').length > 0);
  assert.ok(fmtPercent('en', 0.5).includes('50'));
  assert.ok(fmtPercent('en', 50).includes('50'));
});
test('roles, permissions, dashboard kind', () => {
  assert.equal(normalizeRole('company_owner'), 'owner');
  assert.equal(normalizeRole('Courier'), 'driver');
  assert.equal(normalizeRole('logistics-manager'), 'operations_manager');
  assert.equal(normalizeRole('unknown'), 'customer_service');
  assert.equal(canAccessView('driver', 'finance'), false);
  assert.equal(canAccessView('driver', 'deliveries'), true);
  assert.equal(canAccessView('auditor', 'settings'), false);
  assert.equal(canWrite('auditor', 'shipments'), false);
  assert.equal(canWrite('driver', 'deliveries'), true);
  assert.equal(canWrite('driver', 'billing_records'), false);
  assert.equal(dashboardKind('owner'), 'executive');
  assert.equal(dashboardKind('dispatcher'), 'operations');
});
test('api helpers', () => {
  assert.equal(kindForStatus(404), 'not_found');
  assert.equal(kindForStatus(401), 'unauthorized');
  assert.equal(extractToken({ access_token: 'x' }), 'x');
  assert.equal(identityLaunchUrl({ enabled: false, launch_url: 'https://id.example.com/a' }), null);
  assert.equal(identityLaunchUrl({ launch_url: 'https://id.example.com/a' }), 'https://id.example.com/a');
  assert.equal(identityLaunchUrl({}), null);
});
