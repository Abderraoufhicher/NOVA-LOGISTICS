import { LOCALE_TAGS } from './i18n.js';
export const round2 = (n) => { const x = Number(n) || 0; return Math.sign(x) * Math.round(Math.abs(x) * 100 + 1e-9) / 100; };
export function groupBy(rows = [], key, order = []) {
  const map = new Map(order.map((k) => [k, []]));
  for (const row of rows) { const k = row?.[key] ?? 'other'; if (!map.has(k)) map.set(k, []); map.get(k).push(row); }
  return [...map.entries()].map(([name, items]) => ({ name, items, count: items.length }));
}
export const countBy = (rows = [], key) => groupBy(rows, key).filter((g) => g.count > 0).map(({ name, count }) => ({ label: String(name), value: count }));
export const sumBy = (rows = [], key) => round2(rows.reduce((a, r) => a + (Number(r?.[key]) || 0), 0));
// Volumetric (dimensional) weight: L×W×H(cm)/divisor. Default 5000 (air/road
// express convention); chargeable weight is the greater of actual/volumetric.
export function volumetricWeightKg({ length_cm, width_cm, height_cm, quantity = 1 } = {}, divisor = 5000) {
  const l = Number(length_cm) || 0; const w = Number(width_cm) || 0; const h = Number(height_cm) || 0;
  if (!l || !w || !h || !divisor) return 0;
  return round2((l * w * h / divisor) * (Number(quantity) || 1));
}
export const chargeableWeightKg = (actualKg, volumetricKg) => round2(Math.max(Number(actualKg) || 0, Number(volumetricKg) || 0));
// Local freight estimate from a rate card — used only when the backend
// calculator is unavailable, and always labelled as an estimate in the UI.
export function estimateFreight({ base_rate = 0, rate_per_kg = 0, rate_per_cbm = 0, min_charge = 0 } = {}, { weight_kg = 0, volume_cbm = 0 } = {}) {
  const byWeight = (Number(rate_per_kg) || 0) * (Number(weight_kg) || 0);
  const byVolume = (Number(rate_per_cbm) || 0) * (Number(volume_cbm) || 0);
  const subtotal = (Number(base_rate) || 0) + Math.max(byWeight, byVolume);
  return round2(Math.max(subtotal, Number(min_charge) || 0));
}
export function profitability(revenue, costs) {
  const rev = Number(revenue) || 0; const c = Number(costs) || 0;
  const profit = round2(rev - c);
  return { revenue: round2(rev), costs: round2(c), profit, margin: rev > 0 ? profit / rev : 0 };
}
const DELIVERED = ['delivered'];
export function deliveryStats(deliveries = []) {
  const total = deliveries.length;
  const delivered = deliveries.filter((d) => DELIVERED.includes(d.status)).length;
  const failed = deliveries.filter((d) => d.status === 'failed').length;
  const onTimeRows = deliveries.filter((d) => d.delivered_at && (d.scheduled_at || d.estimated_delivery_at));
  const onTime = onTimeRows.filter((d) => new Date(d.delivered_at) <= new Date(d.scheduled_at || d.estimated_delivery_at)).length;
  return { total, delivered, failed, successRate: total ? delivered / total : 0,
    onTimeRate: onTimeRows.length ? onTime / onTimeRows.length : null, onTimeSample: onTimeRows.length };
}
export function isExpiringSoon(dateStr, days = 30, today = new Date()) {
  if (!dateStr) return false;
  const d = new Date(dateStr); if (Number.isNaN(d.getTime())) return false;
  const diff = (d - today) / 86400000;
  return diff >= 0 && diff <= days;
}
export const isExpired = (dateStr, today = new Date()) => {
  if (!dateStr) return false; const d = new Date(dateStr);
  return !Number.isNaN(d.getTime()) && d < today;
};
export function fmtMoney(locale, amount, currency = 'USD') {
  const n = Number(amount) || 0;
  try { return new Intl.NumberFormat(LOCALE_TAGS[locale] || 'en-US', { style: 'currency', currency: currency || 'USD', maximumFractionDigits: 2 }).format(n); }
  catch { return `${n.toFixed(2)} ${currency || ''}`.trim(); }
}
export const fmtNumber = (locale, amount) => new Intl.NumberFormat(LOCALE_TAGS[locale] || 'en-US', { maximumFractionDigits: 2 }).format(Number(amount) || 0);
export function fmtPercent(locale, value) {
  const n = Number(value) || 0;
  return new Intl.NumberFormat(LOCALE_TAGS[locale] || 'en-US', { style: 'percent', maximumFractionDigits: 1 }).format(n > 1 ? n / 100 : n);
}
export function fmtDate(locale, value) {
  if (!value) return '—'; const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : new Intl.DateTimeFormat(LOCALE_TAGS[locale] || 'en-US', { dateStyle: 'medium' }).format(d);
}
export function fmtDateTime(locale, value) {
  if (!value) return '—'; const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : new Intl.DateTimeFormat(LOCALE_TAGS[locale] || 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(d);
}
export function asArray(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== 'object') return [];
  for (const k of ['items', 'results', 'data', 'rows', 'records', 'entries', 'list', 'events', 'timeline']) {
    if (Array.isArray(data[k])) return data[k];
  }
  const arrays = Object.values(data).filter(Array.isArray);
  return arrays.length === 1 ? arrays[0] : [];
}
export const slugify = (text) => String(text || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
export const initials = (name) => String(name || '?').trim().split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase()).join('') || '?';
export function flattenObject(obj, prefix = '', out = []) {
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flattenObject(v, path, out);
    else if (!Array.isArray(v)) out.push([path, v]);
  }
  return out;
}
export function firstTable(data) {
  if (Array.isArray(data) && data.length && typeof data[0] === 'object') return data;
  if (!data || typeof data !== 'object') return null;
  for (const v of Object.values(data)) if (Array.isArray(v) && v.length && v[0] && typeof v[0] === 'object') return v;
  return null;
}
export function toCsv(rows, columns) {
  const esc = (v) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const head = columns.map(esc).join(',');
  const body = rows.map((r) => columns.map((c) => esc(r?.[c])).join(',')).join('\n');
  return body ? `${head}\n${body}` : head;
}
export function downloadText(filename, text, type = 'text/csv;charset=utf-8') {
  const blob = new Blob(['﻿' + text], { type }); const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 4000);
}
export const CURRENCIES = ['USD', 'EUR', 'AED', 'SAR', 'EGP', 'MAD', 'DZD', 'TND', 'KWD', 'QAR', 'GBP'];
