import React, {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
} from 'react';
import { LOCALES, LOCALE_NAMES, translate } from './i18n.js';
import {
  api, ApiError, extractCompany, extractToken, extractUser,
  getToken, identityLaunchUrl, setToken,
} from './api.js';
import {
  GROUPS, MODULES, REPORT_NAMES, ROLES, SHIPMENT_STATUSES, VIEWS, VIEW_TABS,
  canAccessResource, canAccessView, canSeeSensitive, canWrite,
  dashboardKind, normalizeRole,
} from './modules.js';
import {
  asArray, chargeableWeightKg, countBy, deliveryStats, downloadText,
  estimateFreight, firstTable, flattenObject, fmtDate, fmtDateTime, fmtMoney,
  fmtNumber, fmtPercent, groupBy, initials, isExpired, isExpiringSoon,
  profitability, slugify, sumBy, toCsv, volumetricWeightKg, CURRENCIES,
} from './utils.js';

const Ctx = createContext(null);
const useCtx = () => useContext(Ctx);
const LOCALE_KEY = 'nova_logistics_locale';
const BRAND_KEY = 'nova_logistics_brand';

function errText(t, e) {
  if (!e) return '';
  if (e instanceof ApiError) {
    const byKind = { network: 'errNetwork', timeout: 'errTimeout', unauthorized: 'errUnauthorized',
      forbidden: 'errForbidden', not_found: 'errNotFound', conflict: 'errConflict',
      validation: 'errValidation', server: 'errServer' };
    const base = t(byKind[e.kind] || 'errGeneric');
    if (e.message && !['network', 'timeout'].includes(e.message)
      && !base.includes(e.message) && e.kind !== 'unauthorized') return `${base} (${e.message})`;
    return base;
  }
  return e.message || t('errGeneric');
}
const isDown = (e) => e instanceof ApiError && (e.kind === 'network' || e.kind === 'timeout');
const is404 = (e) => e instanceof ApiError && e.kind === 'not_found';
const isPending = (row) => ['pending', 'submitted', 'pending_approval', 'requested'].includes(row?.status);

// Generic tenant CRUD is primary: /api/resources/{resource}. Dedicated
// collections (documents/approvals/users) try generic first, then their
// own path, only on 404 — never masking real errors.
const FALLBACK_PATHS = { documents: '/documents', approvals: '/approvals', users: '/users' };
async function crud(method, resource, id, body) {
  const call = (base) => {
    const path = id === undefined || id === null ? base : `${base}/${id}`;
    if (method === 'GET') return api.get(path);
    if (method === 'POST') return api.post(path, body ?? {});
    if (method === 'PATCH') return api.patch(path, body ?? {});
    return api.del(path);
  };
  try { return await call(`/resources/${resource}`); } catch (e) {
    if (FALLBACK_PATHS[resource] && is404(e)) return call(FALLBACK_PATHS[resource]);
    throw e;
  }
}
const crudGet = (resource) => crud('GET', resource);
// Try candidate action endpoints in order; only a 404 moves to the next.
async function tryPaths(candidates) {
  let last = null;
  for (const fn of candidates) {
    try { return { data: await fn(), viaFallback: fn !== candidates[0] }; }
    catch (e) { last = e; if (!is404(e)) throw e; }
  }
  throw last;
}
async function fetchIdentityConfig(opts) {
  const { data } = await tryPaths([
    () => api.get('/identity/config', opts),
    () => api.get('/auth/sso/config', opts),
    () => api.get('/identity/sso/config', opts),
  ]);
  return data;
}
function parseHash() {
  const raw = window.location.hash.replace(/^#\/?/, '');
  const [pathPart, queryPart] = raw.split('?');
  return { parts: pathPart.split('/').filter(Boolean), params: new URLSearchParams(queryPart || '') };
}
function navigate(path) { window.location.hash = path; }
const moduleKey = (r) => `module_${r}`;
const viewKey = (v) => `view_${v.replace(/-/g, '_')}`;

function useFetch(fn, deps = []) {
  const [state, setState] = useState({ data: null, loading: true, error: null });
  const fnRef = useRef(fn); fnRef.current = fn;
  const reload = useCallback(async () => {
    setState((s) => ({ ...s, loading: true, error: null }));
    try { const data = await fnRef.current(); setState({ data, loading: false, error: null }); return data; }
    catch (error) { setState({ data: null, loading: false, error }); return null; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload };
}
function useResource(resource) {
  const { data, loading, error, reload } = useFetch(() => crudGet(resource), [resource]);
  return { rows: useMemo(() => asArray(data), [data]), loading, error, reload };
}
// Fetch several resources; a 404 on one yields [] for it (endpoint not yet
// deployed) while network/auth errors surface.
function useResources(names) {
  const key = names.join(',');
  const { data, loading, error, reload } = useFetch(async () => {
    const out = {};
    const results = await Promise.allSettled(names.map((n) => crudGet(n)));
    let fatal = null;
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') out[names[i]] = asArray(r.value);
      else if (is404(r.reason)) out[names[i]] = [];
      else { out[names[i]] = []; fatal = fatal || r.reason; }
    });
    if (fatal && Object.values(out).every((v) => v.length === 0)) throw fatal;
    return out;
  }, [key]);
  return { data: data || {}, loading, error, reload };
}

function LanguageSelector() {
  const { locale, setLocale, t } = useCtx();
  return (
    <label className="lang-select">
      <span className="sr-only">{t('language')}</span>
      <select value={locale} onChange={(e) => setLocale(e.target.value)} aria-label={t('language')}>
        {LOCALES.map((l) => <option key={l} value={l}>{LOCALE_NAMES[l]}</option>)}
      </select>
    </label>
  );
}
function Logo({ onClick }) {
  const { t } = useCtx();
  return (
    <button type="button" className="logo" onClick={onClick}>
      <span className="logo-mark">N</span><span>{t('brand')}</span>
    </button>
  );
}
function ErrorBanner({ error, onRetry }) {
  const { t } = useCtx();
  if (!error) return null;
  const down = isDown(error);
  return (
    <div className={`alert ${down ? 'alert-warn' : 'alert-error'}`} role="alert">
      <span aria-hidden="true">{down ? '📡' : '⚠'}</span>
      <div className="grow">
        {down && <strong>{t('backendDownTitle')}. </strong>}{errText(t, error)}
        {down && <div className="small">{t('backendDownSub')}</div>}
      </div>
      {onRetry && <button type="button" className="btn btn-ghost btn-sm" onClick={onRetry}>{t('retry')}</button>}
    </div>
  );
}
const GOOD = ['active', 'approved', 'delivered', 'paid', 'completed', 'available', 'accepted', 'converted', 'cleared', 'received', 'read', 'authorized', 'arrived', 'resolved'];
const WARN = ['pending', 'draft', 'booked', 'in_transit', 'at_hub', 'out_for_delivery', 'assigned', 'in_progress', 'scheduled', 'planned', 'dispatched', 'on_trip', 'on_hold', 'submitted', 'under_review', 'open', 'unread', 'sent', 'issued', 'requested', 'picked_up', 'packed', 'recorded', 'seasonal', 'investigating', 'rescheduled', 'partially_paid'];
const BAD = ['rejected', 'cancelled', 'expired', 'failed', 'failed_delivery', 'suspended', 'escalated', 'damaged', 'lost', 'overdue', 'returned', 'terminated', 'refunded', 'delayed'];
function StatusBadge({ value }) {
  const { t } = useCtx();
  if (value === null || value === undefined || value === '') return <span className="muted">—</span>;
  const v = String(value);
  const cls = GOOD.includes(v) ? 'good' : BAD.includes(v) ? 'bad' : WARN.includes(v) ? 'warn' : 'info';
  const label = t(`status_${v}`) !== `status_${v}` ? t(`status_${v}`)
    : t(`opt_${v}`) !== `opt_${v}` ? t(`opt_${v}`) : v;
  return <span className={`status-badge ${cls}`}>{label}</span>;
}
function recordTitle(row) {
  if (!row || typeof row !== 'object') return '—';
  return row.name || row.title || row.reference || row.tracking_number || row.plate_number
    || row.invoice_number || row.code || row.label_code || row.customer_name || `#${row.id ?? ''}`;
}
const SECRET_KEY = /(password|hash|secret|token|signature_data)/i;
function formatValue(locale, t, field, value, currency) {
  if (value === null || value === undefined || value === '') return '—';
  if (field?.type === 'checkbox' || typeof value === 'boolean') return value ? t('yes') : t('no');
  if (field?.money) return fmtMoney(locale, value, currency || 'USD');
  if (field?.type === 'date') return fmtDate(locale, value);
  if (field?.type === 'datetime-local') return fmtDateTime(locale, value);
  if (field?.name === 'status') return <StatusBadge value={value} />;
  if (field?.type === 'select') {
    const prefix = field.name === 'role' ? 'role' : 'opt';
    const key = `${prefix}_${value}`;
    return t(key) !== key ? t(key) : String(value);
  }
  if (typeof value === 'number') return fmtNumber(locale, value);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}
function BarChart({ data, coral = false, labelFn }) {
  const { t, locale } = useCtx();
  if (!data?.length) return <p className="muted">{t('noChartData')}</p>;
  const max = Math.max(...data.map((d) => d.value), 1);
  return (
    <div className="bar-chart">
      {data.map((d) => (
        <div className="bar-row" key={d.label}>
          <span>{labelFn ? labelFn(d.label) : d.label}</span>
          <span className="bar-track"><span className={`bar-fill${coral ? ' coral' : ''}`} style={{ display: 'block', width: `${Math.max(3, (d.value / max) * 100)}%` }} /></span>
          <strong>{fmtNumber(locale, d.value)}</strong>
        </div>
      ))}
    </div>
  );
}
const DONUT_COLORS = ['#0e7490', '#2dd4bf', '#f59e0b', '#1a4a6e', '#fb7185', '#84cc16', '#a78bfa'];
function Donut({ data, labelFn }) {
  const { t, locale } = useCtx();
  if (!data?.length) return <p className="muted">{t('noChartData')}</p>;
  const total = data.reduce((a, d) => a + d.value, 0) || 1;
  let acc = 0;
  const stops = data.map((d, i) => {
    const from = (acc / total) * 360; acc += d.value;
    return `${DONUT_COLORS[i % DONUT_COLORS.length]} ${from}deg ${(acc / total) * 360}deg`;
  }).join(', ');
  return (
    <div className="donut-wrap">
      <div className="donut" style={{ background: `conic-gradient(${stops})` }} aria-hidden="true" />
      <div className="legend">
        {data.map((d, i) => (
          <span key={d.label}><i style={{ background: DONUT_COLORS[i % DONUT_COLORS.length] }} />
            {labelFn ? labelFn(d.label) : d.label}: <strong>{fmtNumber(locale, d.value)}</strong></span>
        ))}
      </div>
    </div>
  );
}
function Kpi({ label, value, icon, sub }) {
  return (
    <div className="kpi-card">
      <div className="kpi-label"><span>{label}</span><span className="kpi-icon" aria-hidden="true">{icon}</span></div>
      <div className="kpi-value">{value}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  );
}
function pickNumber(obj, names) {
  if (!obj || typeof obj !== 'object') return null;
  for (const n of names) {
    if (obj[n] !== undefined && obj[n] !== null && !Number.isNaN(Number(obj[n]))) return Number(obj[n]);
    for (const nest of ['kpis', 'summary', 'totals', 'data', 'metrics']) {
      const v = obj[nest]?.[n];
      if (v !== undefined && v !== null && !Number.isNaN(Number(v))) return Number(v);
    }
  }
  return null;
}
const statusLabel = (t) => (v) => (t(`status_${v}`) !== `status_${v}` ? t(`status_${v}`)
  : t(`opt_${v}`) !== `opt_${v}` ? t(`opt_${v}`) : v);

// ---------------------------------------------------------------- Landing
function Landing() {
  const { t, user } = useCtx();
  const scrollTo = (id) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
  const features = [['🧭', 'f1t', 'f1d'], ['📍', 'f2t', 'f2d'], ['🚚', 'f3t', 'f3d'],
    ['💱', 'f4t', 'f4d'], ['✅', 'f5t', 'f5d'], ['🔐', 'f6t', 'f6d']];
  const steps = [['wf1t', 'wf1d'], ['wf2t', 'wf2d'], ['wf3t', 'wf3d'], ['wf4t', 'wf4d']];
  const faqs = [['q1', 'a1'], ['q2', 'a2'], ['q3', 'a3'], ['q4', 'a4']];
  return (
    <div className="landing">
      <header className="landing-nav">
        <Logo onClick={() => navigate('/')} />
        <nav className="landing-links">
          <button type="button" onClick={() => scrollTo('features')}>{t('navFeatures')}</button>
          <button type="button" onClick={() => scrollTo('modules')}>{t('navModules')}</button>
          <button type="button" onClick={() => scrollTo('hosting')}>{t('navHosting')}</button>
          <button type="button" onClick={() => scrollTo('workflow')}>{t('navWorkflow')}</button>
          <button type="button" onClick={() => scrollTo('faq')}>{t('navFaq')}</button>
        </nav>
        <div className="landing-actions">
          <LanguageSelector />
          <button type="button" className="btn btn-outline" onClick={() => navigate('/track')}>{t('navTracking')}</button>
          {user
            ? <button type="button" className="btn btn-primary" onClick={() => navigate('/app/dashboard')}>{t('goToApp')}</button>
            : <>
              <button type="button" className="btn btn-outline" onClick={() => navigate('/login')}>{t('signIn')}</button>
              <button type="button" className="btn btn-primary" onClick={() => navigate('/register')}>{t('getStarted')}</button>
            </>}
        </div>
      </header>
      <section className="hero">
        <div className="hero-copy">
          <span className="eyebrow">{t('heroBadge')}</span>
          <h1>{t('heroTitle')}</h1>
          <p>{t('heroSub')}</p>
          <div className="hero-ctas">
            <button type="button" className="btn btn-mint btn-lg" onClick={() => navigate('/register')}>{t('heroCta')}</button>
            <button type="button" className="btn btn-outline btn-lg" onClick={() => navigate('/track')}>{t('navTracking')}</button>
          </div>
          <p className="hero-note">{t('heroNote')}</p>
          <div className="hero-stats">
            <div className="hero-stat"><strong>30</strong><span>{t('statModules')}</span></div>
            <div className="hero-stat"><strong>3</strong><span>{t('statLanguages')}</span></div>
            <div className="hero-stat"><strong>2</strong><span>{t('statHosting')}</span></div>
            <div className="hero-stat"><strong>11</strong><span>{t('statDashboards')}</span></div>
          </div>
        </div>
        <div className="people-card" aria-hidden="true">
          <h3>{t('heroCardTitle')}</h3>
          <div className="pc-rows">
            {['module_shipments', 'module_vehicles', 'module_deliveries', 'module_quotes'].map((k, i) => (
              <div className="pc-row" key={k}>
                <span className={`avatar${i % 3 === 1 ? ' mint' : i % 3 === 2 ? ' amber' : ''}`}>{['📦', '🚚', '✅', '🧮'][i]}</span>
                <span className="grow strong">{t(k)}</span>
                <span className="route-line"><span>{t('field_origin_city')}</span><span className="arrow">→</span><span>{t('field_destination_city')}</span></span>
              </div>
            ))}
          </div>
          <p className="muted small" style={{ marginTop: '1rem' }}>{t('heroCardNote')}</p>
        </div>
      </section>
      <section className="section" id="features">
        <h2>{t('featuresTitle')}</h2><p className="section-sub">{t('featuresSub')}</p>
        <div className="grid-3">
          {features.map(([icon, title, desc]) => (
            <article className="feature-card" key={title}>
              <div className="feature-icon" aria-hidden="true">{icon}</div>
              <h3>{t(title)}</h3><p>{t(desc)}</p>
            </article>
          ))}
        </div>
      </section>
      <section className="section" id="modules">
        <h2>{t('modulesTitle')}</h2><p className="section-sub">{t('modulesSub')}</p>
        {GROUPS.map((g) => (
          <div key={g.id} style={{ marginBottom: '1.2rem' }}>
            <h3>{t(`group_${g.id}`)}</h3>
            <div className="module-chip-grid">
              {g.resources.map((r) => (
                <span className="module-chip" key={r}><span aria-hidden="true">{MODULES[r].icon}</span>{t(moduleKey(r))}</span>
              ))}
            </div>
          </div>
        ))}
      </section>
      <section className="section" id="hosting">
        <h2>{t('hostingTitle')}</h2><p className="section-sub">{t('hostingSub')}</p>
        <div className="grid-2">
          <article className="card hosting-card featured">
            <div className="feature-icon" aria-hidden="true">☁</div>
            <h3>{t('cloudTitle')}</h3><p>{t('cloudDesc')}</p>
            <p style={{ marginTop: '1rem' }}>
              <button type="button" className="btn btn-primary" onClick={() => navigate('/register?hosting=cloud')}>{t('hostingChoose')}</button>
            </p>
          </article>
          <article className="card hosting-card">
            <div className="feature-icon" aria-hidden="true">🖥</div>
            <h3>{t('selfTitle')}</h3><p>{t('selfDesc')}</p>
            <p style={{ marginTop: '1rem' }}>
              <button type="button" className="btn btn-outline" onClick={() => navigate('/register?hosting=self_hosted')}>{t('hostingChoose')}</button>
            </p>
          </article>
        </div>
      </section>
      <section className="section" id="workflow">
        <h2>{t('workflowTitle')}</h2>
        <div className="workflow">
          {steps.map(([title, desc], i) => (
            <article className="workflow-step" key={title}>
              <div className="step-no">{i + 1}</div><h3>{t(title)}</h3><p className="muted">{t(desc)}</p>
            </article>
          ))}
        </div>
      </section>
      <section className="section" id="faq">
        <h2>{t('faqTitle')}</h2>
        {faqs.map(([q, a]) => (
          <article className="faq-item" key={q}><h3>{t(q)}</h3><p>{t(a)}</p></article>
        ))}
      </section>
      <section className="cta-band">
        <h2>{t('ctaTitle')}</h2><p>{t('ctaSub')}</p>
        <button type="button" className="btn btn-mint btn-lg" onClick={() => navigate('/register')}>{t('heroCta')}</button>
      </section>
      <footer className="footer">
        <div><Logo onClick={() => navigate('/')} /><p>{t('tagline')}</p><p>© {new Date().getFullYear()} {t('brand')}. {t('footerRights')}</p></div>
        <div><h4>{t('footerProduct')}</h4><ul>
          <li><button type="button" className="link" onClick={() => scrollTo('features')}>{t('navFeatures')}</button></li>
          <li><button type="button" className="link" onClick={() => scrollTo('modules')}>{t('navModules')}</button></li>
          <li><button type="button" className="link" onClick={() => navigate('/track')}>{t('navTracking')}</button></li>
        </ul></div>
        <div><h4>{t('footerHosting')}</h4><ul>
          <li>{t('cloudTitle')}</li><li>{t('selfTitle')}</li>
        </ul></div>
        <div><h4>{t('footerLegal')}</h4><ul><li>{t('gpsNote')}</li></ul></div>
      </footer>
    </div>
  );
}

// ---------------------------------------------------------- Public tracking
export function normalizeTracking(data) {
  if (!data || typeof data !== 'object') return null;
  const shipment = data.shipment || data.data || data;
  const events = asArray(data.events || data.timeline || data.history || shipment.events || shipment.timeline);
  return { shipment, events };
}
async function fetchPublicTracking(code) {
  const enc = encodeURIComponent(code);
  const { data } = await tryPaths([
    () => api.get(`/tracking/${enc}`, { auth: false }),
    () => api.get(`/public/tracking/${enc}`, { auth: false }),
    () => api.get(`/shipments/tracking/${enc}`, { auth: false }),
    () => api.get(`/track/${enc}`, { auth: false }),
  ]);
  return normalizeTracking(data);
}
function TrackingTimeline({ events, shipment }) {
  const { t, locale } = useCtx();
  const rows = (events?.length ? events : (shipment?.status
    ? [{ status: shipment.status, created_at: shipment.updated_at || shipment.created_at }] : []))
    .slice().sort((a, b) => new Date(a.created_at || a.timestamp || a.at || 0) - new Date(b.created_at || b.timestamp || b.at || 0));
  if (!rows.length) return <p className="muted">{t('trackingEmpty')}</p>;
  return (
    <ol className="timeline">
      {rows.map((e, i) => (
        <li key={e.id ?? i} className={i === rows.length - 1 ? 'done' : ''}>
          <span className="dot" aria-hidden="true" />
          <div><StatusBadge value={e.status || e.event || e.type} />{' '}
            <span className="muted small">{fmtDateTime(locale, e.created_at || e.timestamp || e.at || e.occurred_at)}</span></div>
          {(e.location || e.city) && <div className="small">📍 {e.location || e.city}</div>}
          {(e.note || e.description || e.message) && <div className="muted small">{e.note || e.description || e.message}</div>}
        </li>
      ))}
    </ol>
  );
}
function PublicTracking({ initialCode = '' }) {
  const { t, locale, toast } = useCtx();
  const [code, setCode] = useState(initialCode);
  const [state, setState] = useState({ loading: false, error: null, result: null, searched: false });
  const search = useCallback(async (value) => {
    const c = String(value || '').trim();
    if (!c) return;
    setState({ loading: true, error: null, result: null, searched: true });
    try {
      const result = await fetchPublicTracking(c);
      setState({ loading: false, error: null, result, searched: true });
    } catch (error) { setState({ loading: false, error, result: null, searched: true }); }
  }, []);
  useEffect(() => { if (initialCode) search(initialCode); }, [initialCode, search]);
  const shipment = state.result?.shipment;
  return (
    <div className="landing">
      <header className="landing-nav">
        <Logo onClick={() => navigate('/')} />
        <div className="landing-actions" style={{ marginInlineStart: 'auto' }}>
          <LanguageSelector />
          <button type="button" className="btn btn-outline" onClick={() => navigate('/')}>{t('backHome')}</button>
          <button type="button" className="btn btn-primary" onClick={() => navigate('/login')}>{t('signIn')}</button>
        </div>
      </header>
      <section className="section track-hero">
        <span className="eyebrow" style={{ background: '#e0f2fe', color: '#075985', borderColor: '#bae6fd' }}>📦 {t('brand')}</span>
        <h1>{t('publicTrackingTitle')}</h1>
        <p className="section-sub" style={{ marginInline: 'auto' }}>{t('publicTrackingSub')}</p>
        <form className="track-input" onSubmit={(e) => { e.preventDefault(); search(code); }}>
          <input value={code} onChange={(e) => setCode(e.target.value)} placeholder={t('trackingNumberPlaceholder')}
            aria-label={t('field_tracking_number')} dir="ltr" required />
          <button type="submit" className="btn btn-primary btn-lg" disabled={state.loading}>
            {state.loading ? t('loading') : t('trackButton')}
          </button>
        </form>
        {state.loading && <div className="spinner" aria-label={t('loading')} />}
        {state.error && !is404(state.error) && <div style={{ maxWidth: 640, margin: '1.2rem auto' }}><ErrorBanner error={state.error} onRetry={() => search(code)} /></div>}
        {state.searched && !state.loading && is404(state.error) && (
          <div className="alert alert-warn" role="alert" style={{ maxWidth: 640, margin: '1.2rem auto' }}>{t('trackingNotFound')}</div>
        )}
        {shipment && (
          <div className="card" style={{ maxWidth: 720, margin: '1.5rem auto', textAlign: 'start' }}>
            <div className="panel-head">
              <h3 dir="ltr">{shipment.tracking_number || shipment.reference || code}</h3>
              <span className="spacer"><StatusBadge value={shipment.status} /></span>
            </div>
            {(shipment.origin_city || shipment.destination_city) && (
              <p className="route-line"><span>{shipment.origin_city || '—'}</span><span className="arrow">→</span><span>{shipment.destination_city || '—'}</span></p>
            )}
            {shipment.estimated_delivery_at && (
              <p className="muted">{t('estimatedDelivery')}: <strong>{fmtDateTime(locale, shipment.estimated_delivery_at)}</strong></p>
            )}
            <h4>{t('trackingTimeline')}</h4>
            <TrackingTimeline events={state.result.events} shipment={shipment} />
            <button type="button" className="btn btn-ghost btn-sm" onClick={async () => {
              const url = `${window.location.origin}${window.location.pathname}#/track/${encodeURIComponent(code.trim())}`;
              try { await navigator.clipboard.writeText(url); toast(t('linkCopied')); } catch { toast(url); }
            }}>{t('copyTrackingLink')}</button>
          </div>
        )}
      </section>
    </div>
  );
}

// ------------------------------------------------------------------- Auth
function SsoButton() {
  const { t } = useCtx();
  const [state, setState] = useState({ checking: true, url: null, error: null });
  useEffect(() => {
    let live = true;
    fetchIdentityConfig({ auth: false })
      .then((cfg) => { if (live) setState({ checking: false, url: identityLaunchUrl(cfg), error: null }); })
      .catch((error) => { if (live) setState({ checking: false, url: null, error }); });
    return () => { live = false; };
  }, []);
  if (state.checking) return <p className="muted small center-note">{t('ssoChecking')}</p>;
  if (!state.url) return <p className="muted small center-note">{t('ssoUnavailable')}</p>;
  return (
    <>
      <div className="divider">{t('signIn')}</div>
      <a className="btn btn-soft btn-block btn-lg" href={state.url}>🔐 {t('ssoButton')}</a>
    </>
  );
}
function AuthShell({ title, sub, children }) {
  const { t } = useCtx();
  const { data: health } = useFetch(() => api.get('/health', { auth: false }), []);
  return (
    <div className="auth-wrap">
      <aside className="auth-side">
        <Logo onClick={() => navigate('/')} />
        <h2>{t('heroTitle')}</h2>
        <p>{t('heroSub')}</p>
        <p className="small">{t('serverStatus')}: {health ? `🟢 ${t('serverOnline')}` : `🔴 ${t('serverOffline')}`}</p>
      </aside>
      <main className="auth-main">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <button type="button" className="link" onClick={() => navigate('/')}>← {t('backHome')}</button>
          <LanguageSelector />
        </div>
        <div className="auth-card"><h1>{title}</h1><p className="muted">{sub}</p>{children}</div>
      </main>
    </div>
  );
}
function Login() {
  const { t, onAuth } = useCtx();
  const [form, setForm] = useState({ email: '', password: '' });
  const [error, setError] = useState(null); const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      const data = await api.post('/auth/login', form, { auth: false });
      await onAuth(data); navigate('/app/dashboard');
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <AuthShell title={t('loginTitle')} sub={t('loginSub')}>
      <form className="form" onSubmit={submit}>
        <ErrorBanner error={error} />
        <div className="field"><label htmlFor="li-email">{t('email')}</label>
          <input id="li-email" type="email" required autoComplete="email" value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })} /></div>
        <div className="field"><label htmlFor="li-pass">{t('password')}</label>
          <input id="li-pass" type="password" required autoComplete="current-password" value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })} /></div>
        <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={busy}>
          {busy ? t('loading') : t('signIn')}
        </button>
      </form>
      <SsoButton />
      <p className="center-note">{t('noAccount')}{' '}
        <button type="button" className="link" onClick={() => navigate('/register')}>{t('getStarted')}</button></p>
      <p className="center-note">
        <button type="button" className="link" onClick={() => navigate('/track')}>{t('navTracking')}</button></p>
    </AuthShell>
  );
}
function Register({ params }) {
  const { t, onAuth } = useCtx();
  const initialHosting = params.get('hosting') === 'self_hosted' ? 'self_hosted' : 'cloud';
  const [form, setForm] = useState({ name: '', email: '', password: '', company_name: '', company_slug: '', hosting_mode: initialHosting });
  const [slugTouched, setSlugTouched] = useState(false);
  const [error, setError] = useState(null); const [busy, setBusy] = useState(false);
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      const payload = { ...form, company_slug: form.company_slug || slugify(form.company_name) };
      const data = await api.post('/auth/register', payload, { auth: false });
      await onAuth(data, { hosting_mode: payload.hosting_mode, company_name: payload.company_name, company_slug: payload.company_slug });
      navigate(`/onboarding?hosting=${payload.hosting_mode}`);
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <AuthShell title={t('registerTitle')} sub={t('registerSub')}>
      <form className="form" onSubmit={submit}>
        <ErrorBanner error={error} />
        <div className="field"><label htmlFor="rg-name">{t('fullName')}</label>
          <input id="rg-name" required autoComplete="name" value={form.name} onChange={(e) => set('name', e.target.value)} /></div>
        <div className="field"><label htmlFor="rg-company">{t('companyName')}</label>
          <input id="rg-company" required value={form.company_name}
            onChange={(e) => { set('company_name', e.target.value); if (!slugTouched) set('company_slug', slugify(e.target.value)); }} /></div>
        <div className="field"><label htmlFor="rg-slug">{t('companySlug')}</label>
          <input id="rg-slug" required dir="ltr" pattern="[a-z0-9][a-z0-9-]*" value={form.company_slug}
            onChange={(e) => { setSlugTouched(true); set('company_slug', slugify(e.target.value)); }} />
          <span className="hint">{t('slugHint')}</span></div>
        <div className="field"><label htmlFor="rg-email">{t('email')}</label>
          <input id="rg-email" type="email" required autoComplete="email" value={form.email} onChange={(e) => set('email', e.target.value)} /></div>
        <div className="field"><label htmlFor="rg-pass">{t('password')}</label>
          <input id="rg-pass" type="password" required minLength={8} autoComplete="new-password" value={form.password} onChange={(e) => set('password', e.target.value)} /></div>
        <div className="field"><label>{t('hostingMode')}</label>
          <div className="hosting-options" role="radiogroup" aria-label={t('hostingMode')}>
            <button type="button" role="radio" aria-checked={form.hosting_mode === 'cloud'}
              className={`hosting-option${form.hosting_mode === 'cloud' ? ' selected' : ''}`}
              onClick={() => set('hosting_mode', 'cloud')}>
              <strong>☁ {t('hostingCloud')}</strong><span>{t('hostingCloudHint')}</span>
            </button>
            <button type="button" role="radio" aria-checked={form.hosting_mode === 'self_hosted'}
              className={`hosting-option${form.hosting_mode === 'self_hosted' ? ' selected' : ''}`}
              onClick={() => set('hosting_mode', 'self_hosted')}>
              <strong>🖥 {t('hostingSelf')}</strong><span>{t('hostingSelfHint')}</span>
            </button>
          </div>
        </div>
        <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={busy}>
          {busy ? t('loading') : t('createWorkspace')}
        </button>
      </form>
      <SsoButton />
      <p className="center-note">{t('haveAccount')}{' '}
        <button type="button" className="link" onClick={() => navigate('/login')}>{t('signIn')}</button></p>
    </AuthShell>
  );
}
function Onboarding({ params }) {
  const { t, company, toast } = useCtx();
  const hosting = params.get('hosting') || company?.hosting_mode || 'cloud';
  const self = hosting === 'self_hosted';
  const steps = self
    ? ['obStepDeploy', 'obStepEnv', 'obStepBackup', 'obStepSso']
    : ['obStepStructure', 'obStepFleet', 'obStepRates', 'obStepSso'];
  const command = 'docker compose up -d --build';
  return (
    <AuthShell title={t('onboardingTitle')} sub={self ? t('onboardingSelfSub') : t('onboardingCloudSub')}>
      <ul className="checklist-steps">
        {steps.map((s, i) => <li key={s}><span className="tick">{i + 1}</span>{t(s)}</li>)}
      </ul>
      {self && (
        <>
          <div className="code-box">{command}</div>
          <div style={{ display: 'flex', gap: '0.6rem', marginTop: '0.8rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-ghost" onClick={async () => {
              try { await navigator.clipboard.writeText(command); toast(t('copied')); } catch { toast(command); }
            }}>{t('copyCommand')}</button>
            <button type="button" className="btn btn-ghost" onClick={() => downloadText(
              '.env.example',
              ['# NOVA Logistics self-hosted', 'DATABASE_URL=postgresql://nova:change-me@db:5432/nova_logistics',
                'JWT_SECRET=change-me-to-a-long-random-secret', 'HOSTING_MODE=self_hosted',
                `COMPANY_SLUG=${company?.slug || company?.company_slug || 'your-company'}`,
                'CORS_ORIGINS=https://logistics.example.com', ''].join('\n'), 'text/plain;charset=utf-8',
            )}>{t('downloadEnv')}</button>
          </div>
        </>
      )}
      <button type="button" className="btn btn-primary btn-lg btn-block" style={{ marginTop: '1.2rem' }}
        onClick={() => navigate('/app/dashboard')}>{t('goToApp')}</button>
    </AuthShell>
  );
}
function SsoCallback({ params }) {
  const { t, onAuth } = useCtx();
  const [error, setError] = useState(null);
  useEffect(() => {
    const code = params.get('code'); const tokenParam = params.get('token') || params.get('access_token');
    (async () => {
      try {
        if (tokenParam) { setToken(tokenParam); await onAuth({ access_token: tokenParam }); }
        else if (code) {
          const { data } = await tryPaths([
            () => api.post('/identity/login', { code }, { auth: false }),
            () => api.post('/auth/sso/callback', { code }, { auth: false }),
            () => api.post('/identity/callback', { code }, { auth: false }),
          ]);
          await onAuth(data);
        } else throw new ApiError('missing code', { kind: 'validation' });
        navigate('/app/dashboard');
      } catch (e) { setError(e); }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <AuthShell title={t('ssoCallbackTitle')} sub={t('loginSub')}>
      {error ? <><ErrorBanner error={error} />
        <button type="button" className="btn btn-primary btn-block" style={{ marginTop: '1rem' }}
          onClick={() => navigate('/login')}>{t('signIn')}</button></>
        : <div className="spinner" aria-label={t('loading')} />}
    </AuthShell>
  );
}

// ------------------------------------------------------------- CRUD engine
function FieldInput({ field, value, onChange }) {
  const { t } = useCtx();
  const id = `f-${field.name}`;
  if (field.type === 'select') {
    const prefix = field.name === 'status' ? 'status' : field.name === 'role' ? 'role' : 'opt';
    return (
      <select id={id} value={value ?? ''} required={field.required} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t('selectOption')}</option>
        {field.options.map((o) => <option key={o} value={o}>{t(`${prefix}_${o}`) !== `${prefix}_${o}` ? t(`${prefix}_${o}`) : o}</option>)}
      </select>
    );
  }
  if (field.type === 'textarea') {
    return <textarea id={id} rows={3} value={value ?? ''} required={field.required} onChange={(e) => onChange(e.target.value)} />;
  }
  if (field.type === 'checkbox') {
    return <input id={id} type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} style={{ width: 'auto' }} />;
  }
  return (
    <input id={id} type={field.type} value={value ?? ''} required={field.required}
      step={field.type === 'number' ? 'any' : undefined}
      autoComplete={field.type === 'password' ? 'new-password' : undefined}
      onChange={(e) => onChange(e.target.value)} />
  );
}
function buildPayload(fields, form, preset) {
  const payload = { ...preset };
  for (const f of fields) {
    let v = form[f.name];
    if (v === '' || v === undefined || v === null) continue;
    if (f.type === 'number') { v = Number(v); if (Number.isNaN(v)) continue; }
    if (f.type === 'checkbox') v = !!v;
    payload[f.name] = v;
  }
  return payload;
}
function ResourceForm({ resource, record, preset = {}, onClose, onSaved }) {
  const { t, role, toast } = useCtx();
  const mod = MODULES[resource];
  const fields = mod.fields.filter((f) => !f.sensitive || canSeeSensitive(role));
  const [form, setForm] = useState(() => {
    const init = { ...preset };
    for (const f of fields) {
      let v = record?.[f.name] ?? preset[f.name] ?? '';
      if (f.type === 'datetime-local' && v) v = String(v).slice(0, 16);
      if (f.type === 'date' && v) v = String(v).slice(0, 10);
      init[f.name] = f.type === 'checkbox' ? !!v : v;
    }
    return init;
  });
  const [error, setError] = useState(null); const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      const payload = buildPayload(fields, form, preset);
      if (record?.id) await crud('PATCH', resource, record.id, payload);
      else await crud('POST', resource, null, payload);
      toast(t('savedOk')); onSaved();
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <div className="modal-scrim" role="dialog" aria-modal="true" aria-label={t(moduleKey(resource))}>
      <div className="modal">
        <h2>{record ? t('editRecord') : t('newRecord')} — {t(moduleKey(resource))}</h2>
        <form onSubmit={submit}>
          <ErrorBanner error={error} />
          <div className="form-grid">
            {fields.map((f) => (
              <div className={`field${f.type === 'textarea' ? ' wide' : ''}`} key={f.name}>
                <label htmlFor={`f-${f.name}`}>{t(`field_${f.name}`)}{f.required ? ' *' : ''}</label>
                <FieldInput field={f} value={form[f.name]} onChange={(v) => setForm({ ...form, [f.name]: v })} />
              </div>
            ))}
          </div>
          <div className="modal-foot">
            <button type="button" className="btn btn-ghost" onClick={onClose}>{t('cancel')}</button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? t('loading') : record ? t('update') : t('create')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
function DetailModal({ resource, record, onClose }) {
  const { t, locale, role } = useCtx();
  const mod = MODULES[resource];
  const known = new Set(mod.fields.map((f) => f.name));
  const extras = Object.entries(record || {}).filter(([k, v]) =>
    !known.has(k) && !SECRET_KEY.test(k) && v !== null && typeof v !== 'object'
    && !['tenant_id', 'company_id'].includes(k));
  return (
    <div className="modal-scrim" role="dialog" aria-modal="true">
      <div className="modal">
        <h2>{recordTitle(record)}</h2>
        <p className="muted">{t(moduleKey(resource))} · {t('idLabel')} {record.id ?? '—'}</p>
        <dl className="detail-list">
          {mod.fields.filter((f) => !f.sensitive || canSeeSensitive(role)).map((f) => (
            <div key={f.name}><dt>{t(`field_${f.name}`)}</dt>
              <dd>{formatValue(locale, t, f, record[f.name], record.currency)}</dd></div>
          ))}
          {extras.map(([k, v]) => (
            <div key={k}><dt>{k}</dt><dd>{typeof v === 'boolean' ? (v ? t('yes') : t('no')) : String(v)}</dd></div>
          ))}
          {record.created_at && <div><dt>{t('createdAt')}</dt><dd>{fmtDateTime(locale, record.created_at)}</dd></div>}
          {record.updated_at && <div><dt>{t('updatedAt')}</dt><dd>{fmtDateTime(locale, record.updated_at)}</dd></div>}
        </dl>
        <div className="modal-foot">
          <button type="button" className="btn btn-primary" onClick={onClose}>{t('close')}</button>
        </div>
      </div>
    </div>
  );
}
// Row actions wired to the contract endpoints, each with a record-update
// fallback only when the action endpoint answers 404 (and the user is told).
function ActionModal({ action, resource, record, onClose, onDone }) {
  const { t, toast } = useCtx();
  const [form, setForm] = useState({ status: '', note: '', recipient: record?.pod_recipient || record?.receiver_name || '', reason: '', scheduled_at: '' });
  const [error, setError] = useState(null); const [busy, setBusy] = useState(false);
  const canvasRef = useRef(null); const drawing = useRef(false);
  const titles = { transition: 'transitionTitle', pod: 'podTitle', fail: 'failTitle',
    redeliver: 'redeliverTitle', authorize: 'authorizeReturn', assign: 'dispatchAssignTitle' };
  const signatureData = () => {
    const c = canvasRef.current;
    if (!c) return null;
    const blank = document.createElement('canvas'); blank.width = c.width; blank.height = c.height;
    return c.toDataURL() === blank.toDataURL() ? null : c.toDataURL('image/png');
  };
  const run = async () => {
    setBusy(true); setError(null);
    const id = record.id;
    try {
      if (action === 'transition') {
        if (!form.status) throw new ApiError(t('requiredField'), { kind: 'validation' });
        const body = { status: form.status, note: form.note || undefined, location: form.note || undefined };
        const { viaFallback } = await tryPaths([
          () => api.post(`/shipments/${id}/transition`, body),
          () => api.post(`/resources/shipments/${id}/transition`, body),
          () => crud('PATCH', 'shipments', id, { status: form.status }),
        ]);
        if (viaFallback) toast(t('endpointUnavailable'));
      } else if (action === 'pod') {
        const body = { recipient_name: form.recipient, pod_recipient: form.recipient,
          pod_method: 'signature', signature: signatureData(), note: form.note || undefined,
          delivered_at: new Date().toISOString(), status: 'delivered' };
        const { viaFallback } = await tryPaths([
          () => api.post(`/deliveries/${id}/pod`, body),
          () => api.post(`/resources/deliveries/${id}/pod`, body),
          () => crud('PATCH', 'deliveries', id, { status: 'delivered', pod_recipient: form.recipient, pod_method: 'signature', delivered_at: body.delivered_at }),
        ]);
        if (viaFallback) toast(t('endpointUnavailable'));
      } else if (action === 'fail') {
        const body = { reason: form.reason, failure_reason: form.reason, status: 'failed' };
        const { viaFallback } = await tryPaths([
          () => api.post(`/deliveries/${id}/fail`, body),
          () => api.post(`/resources/deliveries/${id}/fail`, body),
          () => crud('PATCH', 'deliveries', id, { status: 'failed', failure_reason: form.reason }),
        ]);
        if (viaFallback) toast(t('endpointUnavailable'));
      } else if (action === 'redeliver') {
        const body = { scheduled_at: form.scheduled_at || undefined, status: 'rescheduled' };
        const { viaFallback } = await tryPaths([
          () => api.post(`/deliveries/${id}/redeliver`, body),
          () => api.post(`/resources/deliveries/${id}/redeliver`, body),
          () => crud('PATCH', 'deliveries', id, { status: 'rescheduled', scheduled_at: form.scheduled_at || undefined }),
        ]);
        if (viaFallback) toast(t('endpointUnavailable'));
      } else if (action === 'authorize') {
        const { viaFallback } = await tryPaths([
          () => api.post(`/returns/${id}/authorize`, {}),
          () => api.post(`/resources/returns/${id}/authorize`, {}),
          () => crud('PATCH', 'returns', id, { status: 'authorized' }),
        ]);
        if (viaFallback) toast(t('endpointUnavailable'));
      } else if (action === 'approve' || action === 'reject') {
        const status = action === 'approve' ? 'approved' : 'rejected';
        const { viaFallback } = await tryPaths([
          () => api.post(`/approvals/${id}/${action}`, {}),
          () => api.post(`/resources/approvals/${id}/${action}`, {}),
          () => crud('PATCH', 'approvals', id, { status }),
        ]);
        if (viaFallback) toast(t('endpointUnavailable'));
      } else if (action === 'convert') {
        const { viaFallback } = await tryPaths([
          () => api.post(`/quotes/${id}/convert`, {}),
          () => api.post(`/resources/quotes/${id}/convert`, {}),
          () => api.post(`/freight/quotes/${id}/convert`, {}),
          () => crud('PATCH', 'quotes', id, { status: 'converted' }),
        ]);
        if (viaFallback) toast(t('endpointUnavailable'));
      }
      toast(t('actionOk')); onDone();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const draw = (e) => {
    if (!drawing.current) return;
    const c = canvasRef.current; const rect = c.getBoundingClientRect();
    const ctx = c.getContext('2d'); ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.strokeStyle = '#122a3a';
    const x = (e.clientX - rect.left) * (c.width / rect.width);
    const y = (e.clientY - rect.top) * (c.height / rect.height);
    ctx.lineTo(x, y); ctx.stroke();
  };
  return (
    <div className="modal-scrim" role="dialog" aria-modal="true">
      <div className="modal">
        <h2>{t(titles[action] || 'actions')} — {recordTitle(record)}</h2>
        <ErrorBanner error={error} />
        <div className="form">
          {action === 'transition' && (
            <>
              <div className="field"><label htmlFor="am-status">{t('newStatus')} *</label>
                <select id="am-status" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                  <option value="">{t('selectOption')}</option>
                  {SHIPMENT_STATUSES.map((s) => <option key={s} value={s}>{t(`status_${s}`)}</option>)}
                </select></div>
              <div className="field"><label htmlFor="am-note">{t('locationNote')}</label>
                <input id="am-note" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></div>
            </>
          )}
          {action === 'pod' && (
            <>
              <div className="field"><label htmlFor="am-recipient">{t('podRecipient')}</label>
                <input id="am-recipient" value={form.recipient} onChange={(e) => setForm({ ...form, recipient: e.target.value })} /></div>
              <div className="field"><label>{t('podSignature')}</label>
                <canvas ref={canvasRef} className="sig-pad" width={640} height={160}
                  onPointerDown={(e) => { drawing.current = true; const c = canvasRef.current; const r = c.getBoundingClientRect(); const ctx = c.getContext('2d'); ctx.beginPath(); ctx.moveTo((e.clientX - r.left) * (c.width / r.width), (e.clientY - r.top) * (c.height / r.height)); }}
                  onPointerMove={draw} onPointerUp={() => { drawing.current = false; }} onPointerLeave={() => { drawing.current = false; }} />
                <button type="button" className="link" onClick={() => { const c = canvasRef.current; c?.getContext('2d').clearRect(0, 0, c.width, c.height); }}>{t('podClearSignature')}</button>
                <span className="hint">{t('podNote')}</span></div>
            </>
          )}
          {action === 'fail' && (
            <div className="field"><label htmlFor="am-reason">{t('failureReason')}</label>
              <textarea id="am-reason" rows={3} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></div>
          )}
          {action === 'redeliver' && (
            <div className="field"><label htmlFor="am-when">{t('field_scheduled_at')}</label>
              <input id="am-when" type="datetime-local" value={form.scheduled_at} onChange={(e) => setForm({ ...form, scheduled_at: e.target.value })} /></div>
          )}
          {(action === 'authorize' || action === 'convert') && (
            <p className="muted">{action === 'convert' ? t('convertConfirm') : t('authorizeReturn')}</p>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>{t('cancel')}</button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={run}>
            {busy ? t('loading') : t('save')}
          </button>
        </div>
      </div>
    </div>
  );
}
function TrackingModal({ record, onClose }) {
  const { t } = useCtx();
  const { data, loading, error } = useFetch(async () => {
    try {
      const { data: d } = await tryPaths([
        () => api.get(`/shipments/${record.id}/tracking`),
        () => api.get(`/resources/shipments/${record.id}/tracking`),
      ]);
      return normalizeTracking(d) || { shipment: record, events: [] };
    } catch (e) {
      if (is404(e) && (record.tracking_number || record.reference)) {
        return fetchPublicTracking(record.tracking_number || record.reference);
      }
      throw e;
    }
  }, [record.id]);
  return (
    <div className="modal-scrim" role="dialog" aria-modal="true">
      <div className="modal">
        <h2>{t('trackingTimeline')} — {recordTitle(record)}</h2>
        {loading && <div className="spinner" aria-label={t('loading')} />}
        <ErrorBanner error={error} />
        {data && <TrackingTimeline events={data.events} shipment={data.shipment || record} />}
        <div className="modal-foot">
          <button type="button" className="btn btn-primary" onClick={onClose}>{t('close')}</button>
        </div>
      </div>
    </div>
  );
}
const ACTION_LABELS = { transition: 'transition', tracking: 'tracking', pod: 'pod', fail: 'failDelivery',
  redeliver: 'redeliver', authorize: 'authorizeReturn', convert: 'convertQuote', approve: 'approve', reject: 'reject' };
function ResourceScreen({ resource, preset = {}, title, subtitle }) {
  const { t, locale, role, toast } = useCtx();
  const mod = MODULES[resource];
  const { rows, loading, error, reload } = useResource(resource);
  const [query, setQuery] = useState(''); const [status, setStatus] = useState('');
  const [editing, setEditing] = useState(null); const [creating, setCreating] = useState(false);
  const [detail, setDetail] = useState(null); const [action, setAction] = useState(null);
  const [tracking, setTracking] = useState(null);
  const writable = canWrite(role, resource);
  const columns = useMemo(() => {
    const preferred = mod.fields.filter((f) => f.type !== 'textarea' && (!f.sensitive || canSeeSensitive(role)));
    return preferred.slice(0, 6);
  }, [mod, role]);
  const statusOptions = useMemo(() => [...new Set(rows.map((r) => r.status).filter(Boolean))], [rows]);
  const filtered = rows.filter((r) => {
    if (status && r.status !== status) return false;
    if (!query) return true;
    return JSON.stringify(r).toLowerCase().includes(query.toLowerCase());
  });
  const remove = async (row) => {
    if (!window.confirm(t('confirmDelete'))) return;
    try { await crud('DELETE', resource, row.id); toast(t('deletedOk')); reload(); }
    catch (e) { toast(errText(t, e), true); }
  };
  const exportCsv = () => {
    const cols = ['id', ...mod.fields.map((f) => f.name)];
    downloadText(`${resource}.csv`, toCsv(filtered, cols));
  };
  return (
    <section className="panel">
      <div className="panel-head">
        <div><h3>{title || t(moduleKey(resource))}</h3>
          {subtitle && <div className="muted small">{subtitle}</div>}</div>
        <div className="spacer">
          {!writable && <span className="status-badge warn">{t('readOnlyNote')}</span>}
          <button type="button" className="btn btn-ghost btn-sm" onClick={reload}>{t('refresh')}</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={exportCsv} disabled={!filtered.length}>{t('exportCsv')}</button>
          {writable && <button type="button" className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>+ {t('addNew')}</button>}
        </div>
      </div>
      <div className="toolbar" style={{ marginBottom: '1rem' }}>
        <input type="search" className="grow" placeholder={t('filterSearch')} value={query}
          onChange={(e) => setQuery(e.target.value)} aria-label={t('search')} />
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t('field_status')}>
          <option value="">{t('allStatuses')}</option>
          {statusOptions.map((s) => <option key={s} value={s}>{statusLabel(t)(s)}</option>)}
        </select>
        <span className="muted small">{fmtNumber(locale, filtered.length)} {t('recordsCount')}</span>
      </div>
      {loading && <div className="spinner" aria-label={t('loading')} />}
      <ErrorBanner error={error} onRetry={reload} />
      {!loading && !error && filtered.length === 0 && (
        <div className="empty-state"><span className="empty-icon" aria-hidden="true">{mod.icon}</span>
          <strong>{t('noRecords')}</strong><p>{t('noRecordsSub')}</p></div>
      )}
      {!loading && filtered.length > 0 && (
        <div className="table-wrap"><table className="data">
          <thead><tr>
            {columns.map((f) => <th key={f.name}>{t(`field_${f.name}`)}</th>)}
            <th>{t('actions')}</th>
          </tr></thead>
          <tbody>
            {filtered.map((row) => (
              <tr key={row.id ?? JSON.stringify(row)}>
                {columns.map((f, i) => (
                  <td key={f.name}>{i === 0
                    ? <button type="button" className="link strong" onClick={() => setDetail(row)}>{formatValue(locale, t, f, row[f.name] ?? recordTitle(row), row.currency)}</button>
                    : formatValue(locale, t, f, row[f.name], row.currency)}</td>
                ))}
                <td><div className="row-actions">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDetail(row)}>{t('view')}</button>
                  {writable && (mod.actions || []).map((a) => (
                    <button key={a} type="button" className="btn btn-soft btn-sm"
                      onClick={() => (a === 'tracking' ? setTracking(row) : setAction({ action: a, row }))}>
                      {t(ACTION_LABELS[a] || a)}
                    </button>
                  ))}
                  {!writable && (mod.actions || []).includes('tracking') && (
                    <button type="button" className="btn btn-soft btn-sm" onClick={() => setTracking(row)}>{t('tracking')}</button>
                  )}
                  {writable && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(row)}>{t('edit')}</button>}
                  {writable && <button type="button" className="btn btn-danger btn-sm" onClick={() => remove(row)}>{t('delete')}</button>}
                </div></td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      {(creating || editing) && (
        <ResourceForm resource={resource} record={editing} preset={preset}
          onClose={() => { setCreating(false); setEditing(null); }}
          onSaved={() => { setCreating(false); setEditing(null); reload(); }} />
      )}
      {detail && <DetailModal resource={resource} record={detail} onClose={() => setDetail(null)} />}
      {action && <ActionModal action={action.action} resource={resource} record={action.row}
        onClose={() => setAction(null)} onDone={() => { setAction(null); reload(); }} />}
      {tracking && <TrackingModal record={tracking} onClose={() => setTracking(null)} />}
    </section>
  );
}
function TabsScreen({ tabs, extra = null }) {
  const { t } = useCtx();
  const [active, setActive] = useState(tabs[0]);
  return (
    <>
      <div className="tabs" role="tablist">
        {tabs.map((r) => (
          <button key={r} type="button" role="tab" aria-selected={active === r}
            className={`tab-btn${active === r ? ' active' : ''}`} onClick={() => setActive(r)}>
            {MODULES[r].icon} {t(moduleKey(r))}
          </button>
        ))}
        {extra?.label && (
          <button type="button" role="tab" aria-selected={active === '__extra'}
            className={`tab-btn${active === '__extra' ? ' active' : ''}`} onClick={() => setActive('__extra')}>
            {extra.label}
          </button>
        )}
      </div>
      {active === '__extra' && extra ? extra.node : <ResourceScreen resource={active} />}
    </>
  );
}

// --------------------------------------------------------------- Dashboard
function Dashboard() {
  const { t, locale, role } = useCtx();
  const [kind, setKind] = useState(dashboardKind(role));
  const { data: dash } = useFetch(async () => {
    try {
      const { data } = await tryPaths([
        () => api.get('/dashboard'), () => api.get('/dashboard/summary'), () => api.get('/reports/dashboard'),
      ]);
      return data;
    } catch (e) { if (is404(e)) return null; throw e; }
  }, []);
  const names = ['shipments', 'deliveries', 'vehicles', 'drivers', 'costs', 'billing_records',
    'incidents', 'returns', 'quotes', 'approvals', 'documents'];
  const { data, loading, error, reload } = useResources(names);
  const shipments = data.shipments || []; const deliveries = data.deliveries || [];
  const vehicles = data.vehicles || []; const drivers = data.drivers || [];
  const stats = deliveryStats(deliveries);
  const revenue = pickNumber(dash, ['revenue', 'total_revenue', 'billed_revenue']) ?? sumBy(data.billing_records || [], 'total_amount');
  const costs = pickNumber(dash, ['costs', 'total_costs']) ?? sumBy(data.costs || [], 'amount');
  const prof = profitability(revenue, costs);
  const currency = (data.billing_records || [])[0]?.currency || 'USD';
  const expiring = [
    ...vehicles.flatMap((v) => [v.registration_expiry, v.insurance_expiry]),
    ...drivers.map((d) => d.license_expiry),
    ...(data.documents || []).map((d) => d.expiry_date),
  ].filter((d) => isExpiringSoon(d) || isExpired(d)).length;
  const byStatus = (rows) => countBy(rows, 'status');
  const kpis = kind === 'executive' ? [
    [t('kpiShipments'), fmtNumber(locale, pickNumber(dash, ['shipments', 'total_shipments', 'shipments_count']) ?? shipments.length), '📦'],
    [t('kpiRevenue'), fmtMoney(locale, revenue, currency), '💳'],
    [t('kpiCosts'), fmtMoney(locale, costs, currency), '🧾'],
    [t('kpiProfit'), fmtMoney(locale, prof.profit, currency), '📈', `${t('kpiMargin')}: ${fmtPercent(locale, prof.margin)}`],
    [t('kpiDeliverySuccess'), fmtPercent(locale, stats.successRate), '✅'],
    [t('kpiOnTime'), stats.onTimeRate === null ? '—' : fmtPercent(locale, stats.onTimeRate), '⏱'],
    [t('kpiOpenIncidents'), fmtNumber(locale, (data.incidents || []).filter((i) => ['open', 'investigating', 'escalated'].includes(i.status)).length), '⚠'],
    [t('kpiPendingApprovals'), fmtNumber(locale, (data.approvals || []).filter(isPending).length), '✔'],
  ] : [
    [t('kpiShipments'), fmtNumber(locale, shipments.length), '📦'],
    [t('kpiInTransit'), fmtNumber(locale, shipments.filter((s) => s.status === 'in_transit').length), '🚚'],
    [t('kpiOutForDelivery'), fmtNumber(locale, shipments.filter((s) => s.status === 'out_for_delivery').length + deliveries.filter((d) => d.status === 'out_for_delivery').length), '🛵'],
    [t('kpiDelivered'), fmtNumber(locale, stats.delivered), '✅'],
    [t('kpiFailedDeliveries'), fmtNumber(locale, stats.failed), '↩'],
    [t('kpiActiveVehicles'), fmtNumber(locale, vehicles.filter((v) => v.status === 'available').length), '🚛'],
    [t('kpiDriversAvailable'), fmtNumber(locale, drivers.filter((d) => d.status === 'available').length), '🧑‍✈️'],
    [t('kpiExpiringDocs'), fmtNumber(locale, expiring), '🗂'],
  ];
  return (
    <>
      <div className="toolbar">
        <div className="tabs" role="tablist" aria-label={t('switchDashboard')}>
          <button type="button" className={`tab-btn${kind === 'executive' ? ' active' : ''}`} onClick={() => setKind('executive')}>{t('dashboardExecutive')}</button>
          <button type="button" className={`tab-btn${kind === 'operations' ? ' active' : ''}`} onClick={() => setKind('operations')}>{t('dashboardOperations')}</button>
        </div>
        <span className="muted small">{t('dashboardSub')}{dash ? ` · ${t('fromServer')}` : ` · ${t('computedLocally')}`}</span>
      </div>
      {loading && <div className="spinner" aria-label={t('loading')} />}
      <ErrorBanner error={error} onRetry={reload} />
      <div className="kpi-grid">
        {kpis.map(([label, value, icon, sub]) => <Kpi key={label} label={label} value={value} icon={icon} sub={sub} />)}
      </div>
      <div className="two-col">
        <section className="panel"><h3>{t('chartShipmentStatus')}</h3>
          <BarChart data={byStatus(shipments)} labelFn={statusLabel(t)} /></section>
        <section className="panel"><h3>{t('chartShipmentMode')}</h3>
          <Donut data={countBy(shipments, 'mode')} labelFn={statusLabel(t)} /></section>
      </div>
      <div className="two-col">
        <section className="panel"><h3>{t('chartDeliveryStatus')}</h3>
          <BarChart data={byStatus(deliveries)} coral labelFn={statusLabel(t)} /></section>
        <section className="panel"><h3>{kind === 'executive' ? t('chartCostsType') : t('chartVehicleStatus')}</h3>
          {kind === 'executive'
            ? <BarChart data={groupBy(data.costs || [], 'cost_type').map((g) => ({ label: g.name, value: sumBy(g.items, 'amount') })).filter((d) => d.value > 0)} labelFn={statusLabel(t)} />
            : <Donut data={byStatus(vehicles)} labelFn={statusLabel(t)} />}</section>
      </div>
      <div className="two-col">
        <section className="panel">
          <div className="panel-head"><h3>{t('quickActions')}</h3></div>
          <div className="toolbar">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/app/shipments')}>📦 {t('module_shipments')}</button>
            <button type="button" className="btn btn-soft btn-sm" onClick={() => navigate('/app/dispatch')}>🧭 {t('view_dispatch')}</button>
            <button type="button" className="btn btn-soft btn-sm" onClick={() => navigate('/app/freight')}>🧮 {t('quoteCalculator')}</button>
            <button type="button" className="btn btn-soft btn-sm" onClick={() => navigate('/app/deliveries')}>✅ {t('module_deliveries')}</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate('/track')}>📍 {t('navTracking')}</button>
          </div>
          <p className="map-note" style={{ marginTop: '1rem' }}>{t('gpsNote')}</p>
        </section>
        <section className="panel">
          <div className="panel-head"><h3>{t('recentActivity')}</h3>
            <span className="spacer"><button type="button" className="link" onClick={() => navigate('/app/shipments')}>{t('viewAll')}</button></span></div>
          {shipments.length === 0 ? <p className="muted">{t('noRecords')}</p> : (
            <div className="pc-rows">
              {shipments.slice(0, 6).map((s) => (
                <div className="pc-row" key={s.id}>
                  <span className="avatar mint">📦</span>
                  <span className="grow"><strong>{recordTitle(s)}</strong>
                    <span className="muted small" style={{ display: 'block' }}>
                      {[s.origin_city, s.destination_city].filter(Boolean).join(' → ')}</span></span>
                  <StatusBadge value={s.status} />
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- Dispatch
function Dispatch() {
  const { t, locale, role, toast } = useCtx();
  const { data, loading, error, reload } = useResources(
    ['shipments', 'transport_orders', 'drivers', 'vehicles', 'routes', 'trips']);
  const [assigning, setAssigning] = useState(null);
  const shipments = data.shipments || []; const orders = data.transport_orders || [];
  const awaiting = shipments.filter((s) => ['draft', 'booked', 'picked_up', 'at_hub'].includes(s.status));
  const activeOrders = orders.filter((o) => ['assigned', 'in_progress'].includes(o.status));
  const availDrivers = (data.drivers || []).filter((d) => d.status === 'available');
  const availVehicles = (data.vehicles || []).filter((v) => v.status === 'available');
  const activeTrips = (data.trips || []).filter((x) => ['dispatched', 'in_progress', 'delayed'].includes(x.status));
  return (
    <>
      {loading && <div className="spinner" aria-label={t('loading')} />}
      <ErrorBanner error={error} onRetry={reload} />
      <div className="kpi-grid">
        <Kpi label={t('awaitingDispatch')} value={fmtNumber(locale, awaiting.length)} icon="📦" />
        <Kpi label={t('assigned')} value={fmtNumber(locale, activeOrders.length)} icon="🧭" />
        <Kpi label={t('availableDrivers')} value={fmtNumber(locale, availDrivers.length)} icon="🧑‍✈️" />
        <Kpi label={t('availableVehicles')} value={fmtNumber(locale, availVehicles.length)} icon="🚚" />
        <Kpi label={t('activeTrips')} value={fmtNumber(locale, activeTrips.length)} icon="🗺" />
      </div>
      <div className="dispatch-grid">
        <section className="dispatch-col">
          <h4>{t('awaitingDispatch')} <span className="status-badge warn">{awaiting.length}</span></h4>
          {awaiting.length === 0 && <p className="muted small">{t('noRecords')}</p>}
          {awaiting.map((s) => (
            <div className="ship-card" key={s.id}>
              <strong>{recordTitle(s)}</strong>
              <span className="muted small">{[s.origin_city, s.destination_city].filter(Boolean).join(' → ') || '—'}</span>
              <div style={{ display: 'flex', gap: '.4rem', marginTop: '.5rem', flexWrap: 'wrap' }}>
                <StatusBadge value={s.status} />
                {canWrite(role, 'transport_orders') && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => setAssigning(s)}>{t('assign')}</button>
                )}
              </div>
            </div>
          ))}
        </section>
        <section className="dispatch-col">
          <h4>{t('module_transport_orders')} <span className="status-badge info">{activeOrders.length}</span></h4>
          {activeOrders.length === 0 && <p className="muted small">{t('noRecords')}</p>}
          {activeOrders.map((o) => (
            <div className="ship-card" key={o.id}>
              <strong>{recordTitle(o)}</strong>
              <span className="muted small">
                {t('field_driver_id')}: {o.driver_id ?? '—'} · {t('field_vehicle_id')}: {o.vehicle_id ?? '—'}
                {o.scheduled_at ? ` · ${fmtDateTime(locale, o.scheduled_at)}` : ''}
              </span>
              <div style={{ marginTop: '.5rem' }}><StatusBadge value={o.status} /></div>
            </div>
          ))}
        </section>
        <section className="dispatch-col">
          <h4>{t('availableDrivers')} / {t('availableVehicles')}</h4>
          {availDrivers.map((d) => (
            <div className="ship-card" key={`d${d.id}`}><strong>🧑‍✈️ {recordTitle(d)}</strong>
              <span className="muted small">{d.phone || ''}</span></div>
          ))}
          {availVehicles.map((v) => (
            <div className="ship-card" key={`v${v.id}`}><strong>🚚 {v.plate_number || recordTitle(v)}</strong>
              <span className="muted small">{[v.make, v.model].filter(Boolean).join(' ')}</span></div>
          ))}
          {availDrivers.length + availVehicles.length === 0 && <p className="muted small">{t('noRecords')}</p>}
        </section>
        <section className="dispatch-col">
          <h4>{t('activeTrips')} <span className="status-badge good">{activeTrips.length}</span></h4>
          {activeTrips.length === 0 && <p className="muted small">{t('noRecords')}</p>}
          {activeTrips.map((x) => (
            <div className="ship-card" key={x.id}><strong>{recordTitle(x)}</strong>
              <span className="muted small">{x.departure_at ? fmtDateTime(locale, x.departure_at) : ''}</span>
              <div style={{ marginTop: '.5rem' }}><StatusBadge value={x.status} /></div></div>
          ))}
        </section>
      </div>
      <ResourceScreen resource="transport_orders" />
      {assigning && (
        <AssignModal shipment={assigning} drivers={data.drivers || []} vehicles={data.vehicles || []}
          routes={data.routes || []} trips={data.trips || []}
          onClose={() => setAssigning(null)}
          onDone={(msg) => { setAssigning(null); if (msg) toast(msg); reload(); }} />
      )}
    </>
  );
}
function AssignModal({ shipment, drivers, vehicles, routes, trips, onClose, onDone }) {
  const { t, toast } = useCtx();
  const [form, setForm] = useState({ driver_id: '', vehicle_id: '', route_id: '', trip_id: '', scheduled_at: '' });
  const [error, setError] = useState(null); const [busy, setBusy] = useState(false);
  const num = (v) => (v === '' ? undefined : Number(v));
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setError(null);
    const body = { shipment_id: shipment.id, driver_id: num(form.driver_id), vehicle_id: num(form.vehicle_id),
      route_id: num(form.route_id), trip_id: num(form.trip_id),
      scheduled_at: form.scheduled_at || undefined, status: 'assigned' };
    try {
      const { viaFallback } = await tryPaths([
        () => api.post('/dispatch/assign', body),
        () => api.post('/dispatch/assignments', body),
        () => crud('POST', 'transport_orders', null, { ...body, origin_city: shipment.origin_city, destination_city: shipment.destination_city, customer_id: shipment.customer_id }),
      ]);
      toast(t('actionOk'));
      onDone(viaFallback ? t('dispatchFallback') : null);
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  const picker = (label, key, rows, labelFn) => (
    <div className="field"><label htmlFor={`as-${key}`}>{label}</label>
      <select id={`as-${key}`} value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })}>
        <option value="">{t('selectOption')}</option>
        {rows.map((r) => <option key={r.id} value={r.id}>{labelFn(r)}{r.status ? ` (${statusLabel(t)(r.status)})` : ''}</option>)}
      </select></div>
  );
  return (
    <div className="modal-scrim" role="dialog" aria-modal="true">
      <div className="modal">
        <h2>{t('dispatchAssignTitle')} — {recordTitle(shipment)}</h2>
        <p className="muted small">{t('dispatchNote')}</p>
        <form onSubmit={submit}>
          <ErrorBanner error={error} />
          <div className="form-grid">
            {picker(t('module_drivers'), 'driver_id', drivers, recordTitle)}
            {picker(t('module_vehicles'), 'vehicle_id', vehicles, (v) => v.plate_number || recordTitle(v))}
            {picker(t('module_routes'), 'route_id', routes, recordTitle)}
            {picker(t('module_trips'), 'trip_id', trips, recordTitle)}
            <div className="field"><label htmlFor="as-when">{t('field_scheduled_at')}</label>
              <input id="as-when" type="datetime-local" value={form.scheduled_at}
                onChange={(e) => setForm({ ...form, scheduled_at: e.target.value })} /></div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn btn-ghost" onClick={onClose}>{t('cancel')}</button>
            <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? t('loading') : t('assign')}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ----------------------------------------------------------------- Freight
function QuoteCalculator() {
  const { t, locale, toast } = useCtx();
  const { rows: rateCards } = useResource('rate_cards');
  const [form, setForm] = useState({ mode: 'road', origin_city: '', destination_city: '',
    weight_kg: '', volume_cbm: '', packages_count: 1, length_cm: '', width_cm: '', height_cm: '',
    rate_card_id: '', currency: 'USD', customer_id: '' });
  const [result, setResult] = useState(null); const [error, setError] = useState(null); const [busy, setBusy] = useState(false);
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const volumetric = volumetricWeightKg({ ...form, quantity: form.packages_count });
  const chargeable = chargeableWeightKg(form.weight_kg, volumetric);
  const calculate = async (e) => {
    e.preventDefault(); setBusy(true); setError(null); setResult(null);
    const body = { mode: form.mode, origin_city: form.origin_city, destination_city: form.destination_city,
      weight_kg: Number(form.weight_kg) || 0, chargeable_weight_kg: chargeable,
      volume_cbm: Number(form.volume_cbm) || 0, packages_count: Number(form.packages_count) || 1,
      rate_card_id: form.rate_card_id ? Number(form.rate_card_id) : undefined, currency: form.currency };
    try {
      const { data } = await tryPaths([
        () => api.post('/quotes/calculate', body),
        () => api.post('/freight/quote/calculate', body),
        () => api.post('/freight/quotes/calculate', body),
        () => api.post('/rate_cards/calculate', body),
      ]);
      const amount = pickNumber(data, ['amount', 'total', 'total_amount', 'price', 'quoted_amount', 'freight_amount']);
      if (amount === null) throw new ApiError('no amount', { kind: 'not_found' });
      setResult({ amount, currency: data.currency || form.currency, source: 'server', raw: data });
    } catch (err) {
      if (is404(err)) {
        const card = rateCards.find((c) => String(c.id) === String(form.rate_card_id))
          || rateCards.find((c) => c.mode === form.mode && c.status === 'active') || rateCards[0];
        if (card) {
          setResult({ amount: estimateFreight(card, { weight_kg: chargeable, volume_cbm: form.volume_cbm }),
            currency: card.currency || form.currency, source: 'estimate', card });
        } else setError(err);
      } else setError(err);
    } finally { setBusy(false); }
  };
  const saveQuote = async () => {
    try {
      await crud('POST', 'quotes', null, { mode: form.mode, origin_city: form.origin_city,
        destination_city: form.destination_city, weight_kg: chargeable,
        volume_cbm: Number(form.volume_cbm) || undefined,
        packages_count: Number(form.packages_count) || 1,
        customer_id: form.customer_id ? Number(form.customer_id) : undefined,
        amount: result.amount, currency: result.currency, status: 'draft' });
      toast(t('savedOk'));
    } catch (e) { toast(errText(t, e), true); }
  };
  const numField = (label, key, required = false) => (
    <div className="field"><label htmlFor={`qc-${key}`}>{label}{required ? ' *' : ''}</label>
      <input id={`qc-${key}`} type="number" step="any" min="0" required={required} value={form[key]}
        onChange={(e) => set(key, e.target.value)} /></div>
  );
  return (
    <div className="two-col">
      <section className="panel">
        <h3>🧮 {t('quoteCalculator')}</h3>
        <p className="muted small">{t('quoteCalcNote')}</p>
        <form onSubmit={calculate}>
          <ErrorBanner error={error} />
          <div className="form-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '1rem' }}>
            <div className="field"><label htmlFor="qc-mode">{t('field_mode')}</label>
              <select id="qc-mode" value={form.mode} onChange={(e) => set('mode', e.target.value)}>
                {['road', 'air', 'sea', 'rail', 'courier', 'multimodal'].map((m) => <option key={m} value={m}>{t(`opt_${m}`)}</option>)}
              </select></div>
            <div className="field"><label htmlFor="qc-card">{t('module_rate_cards')}</label>
              <select id="qc-card" value={form.rate_card_id} onChange={(e) => set('rate_card_id', e.target.value)}>
                <option value="">{t('selectOption')}</option>
                {rateCards.map((c) => <option key={c.id} value={c.id}>{recordTitle(c)} ({statusLabel(t)(c.status || '')})</option>)}
              </select></div>
            <div className="field"><label htmlFor="qc-origin">{t('field_origin_city')} *</label>
              <input id="qc-origin" required value={form.origin_city} onChange={(e) => set('origin_city', e.target.value)} /></div>
            <div className="field"><label htmlFor="qc-dest">{t('field_destination_city')} *</label>
              <input id="qc-dest" required value={form.destination_city} onChange={(e) => set('destination_city', e.target.value)} /></div>
            {numField(t('field_weight_kg'), 'weight_kg', true)}
            {numField(t('field_volume_cbm'), 'volume_cbm')}
            {numField(t('field_packages_count'), 'packages_count')}
            {numField(t('field_customer_id'), 'customer_id')}
            {numField(t('field_length_cm'), 'length_cm')}
            {numField(t('field_width_cm'), 'width_cm')}
            {numField(t('field_height_cm'), 'height_cm')}
            <div className="field"><label htmlFor="qc-currency">{t('currencyLabel')}</label>
              <select id="qc-currency" value={form.currency} onChange={(e) => set('currency', e.target.value)}>
                {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select></div>
          </div>
          <p className="muted small">
            {t('volumetricWeight')}: <strong>{fmtNumber(locale, volumetric)}</strong> ·{' '}
            {t('chargeableWeight')}: <strong>{fmtNumber(locale, chargeable)}</strong>
          </p>
          <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? t('loading') : t('calculate')}</button>
        </form>
      </section>
      <section className="calc-result" aria-live="polite">
        <h3>{t('calculatedQuote')}</h3>
        {result ? (
          <>
            <p className="big-number">{fmtMoney(locale, result.amount, result.currency)}</p>
            <p>{result.source === 'server' ? `🟢 ${t('serverCalculated')}` : `🟡 ${t('estimateOnly')}`}
              {result.card ? ` · ${recordTitle(result.card)}` : ''}</p>
            <p className="small">{form.origin_city} → {form.destination_city} · {t(`opt_${form.mode}`)} · {fmtNumber(locale, chargeable)} kg</p>
            <button type="button" className="btn btn-mint" onClick={saveQuote}>{t('saveAsQuote')}</button>
          </>
        ) : <p>{t('quoteCalcNote')}</p>}
      </section>
    </div>
  );
}
function Finance() {
  const { t, locale } = useCtx();
  const { data: serverProf } = useFetch(async () => {
    try {
      const { data } = await tryPaths([
        () => api.get('/reports/profitability'), () => api.get('/profitability'), () => api.get('/finance/profitability'),
      ]);
      return data;
    } catch (e) { if (is404(e)) return null; throw e; }
  }, []);
  const { data, loading, error, reload } = useResources(['costs', 'billing_records', 'shipments']);
  const revenue = pickNumber(serverProf, ['revenue', 'total_revenue']) ?? sumBy(data.billing_records || [], 'total_amount');
  const costs = pickNumber(serverProf, ['costs', 'total_costs']) ?? sumBy(data.costs || [], 'amount');
  const prof = profitability(revenue, costs);
  const currency = (data.billing_records || [])[0]?.currency || 'USD';
  const paid = sumBy(data.billing_records || [], 'paid_amount');
  return (
    <>
      {loading && <div className="spinner" aria-label={t('loading')} />}
      <ErrorBanner error={error} onRetry={reload} />
      <section className="panel">
        <div className="panel-head"><h3>📈 {t('profitability')}</h3>
          <span className="muted small">{serverProf ? t('fromServer') : t('computedLocally')}</span></div>
        <p className="muted small">{t('profitabilityNote')}</p>
        <div className="kpi-grid">
          <Kpi label={t('revenue')} value={fmtMoney(locale, prof.revenue, currency)} icon="💳" />
          <Kpi label={t('costsLabel')} value={fmtMoney(locale, prof.costs, currency)} icon="🧾" />
          <Kpi label={t('kpiProfit')} value={fmtMoney(locale, prof.profit, currency)} icon="📈" />
          <Kpi label={t('kpiMargin')} value={fmtPercent(locale, prof.margin)} icon="％" />
          <Kpi label={t('field_paid_amount')} value={fmtMoney(locale, paid, currency)} icon="✅" />
        </div>
        <div className="two-col" style={{ marginTop: '1.2rem' }}>
          <div><h4>{t('chartCostsType')}</h4>
            <BarChart coral labelFn={statusLabel(t)}
              data={groupBy(data.costs || [], 'cost_type').map((g) => ({ label: g.name, value: sumBy(g.items, 'amount') })).filter((d) => d.value > 0)} /></div>
          <div><h4>{t('chartBillingStatus')}</h4>
            <Donut data={countBy(data.billing_records || [], 'status')} labelFn={statusLabel(t)} /></div>
        </div>
      </section>
      <TabsScreen tabs={VIEW_TABS.finance} />
    </>
  );
}
function Approvals() {
  const { t, locale, role } = useCtx();
  const { rows, loading, error, reload } = useResource('approvals');
  const [action, setAction] = useState(null);
  const pending = rows.filter(isPending);
  const decided = rows.filter((r) => !isPending(r));
  const renderList = (list, withActions) => (
    list.length === 0 ? <p className="muted">{t('noApprovals')}</p> : (
      <div className="pc-rows">
        {list.map((r) => (
          <div className="pc-row" key={r.id}>
            <span className="avatar amber">✔</span>
            <span className="grow"><strong>{recordTitle(r)}</strong>
              <span className="muted small" style={{ display: 'block' }}>
                {[r.entity_type ? statusLabel(t)(r.entity_type) : '', r.requested_by,
                  r.amount ? fmtMoney(locale, r.amount, r.currency || 'USD') : ''].filter(Boolean).join(' · ')}
              </span></span>
            <StatusBadge value={r.status} />
            {withActions && role !== 'auditor' && (
              <>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setAction({ action: 'approve', row: r })}>{t('approve')}</button>
                <button type="button" className="btn btn-danger btn-sm" onClick={() => setAction({ action: 'reject', row: r })}>{t('reject')}</button>
              </>
            )}
          </div>
        ))}
      </div>
    )
  );
  return (
    <>
      {loading && <div className="spinner" aria-label={t('loading')} />}
      <ErrorBanner error={error} onRetry={reload} />
      <section className="panel"><h3>{t('pendingApprovals')} ({fmtNumber(locale, pending.length)})</h3>{renderList(pending, true)}</section>
      <section className="panel"><h3>{t('decidedApprovals')}</h3>{renderList(decided.slice(0, 20), false)}</section>
      <ResourceScreen resource="approvals" />
      {action && <ActionModal action={action.action} resource="approvals" record={action.row}
        onClose={() => setAction(null)} onDone={() => { setAction(null); reload(); }} />}
    </>
  );
}
// ----------------------------------------------------------------- Reports
function localReport(name, data, t, locale) {
  const shipments = data.shipments || []; const deliveries = data.deliveries || [];
  const stats = deliveryStats(deliveries);
  const money = (v) => fmtMoney(locale, v, (data.billing_records || [])[0]?.currency || 'USD');
  const num = (v) => fmtNumber(locale, v);
  const byStatusRows = (rows) => countBy(rows, 'status').map((d) => [statusLabel(t)(d.label), num(d.value)]);
  switch (name) {
    case 'shipments': return [[t('kpiShipments'), num(shipments.length)],
      [t('field_weight_kg'), num(sumBy(shipments, 'weight_kg'))],
      [t('field_freight_amount'), money(sumBy(shipments, 'freight_amount'))], ...byStatusRows(shipments)];
    case 'delivery-performance': return [[t('countLabel'), num(stats.total)], [t('kpiDelivered'), num(stats.delivered)],
      [t('kpiFailedDeliveries'), num(stats.failed)], [t('kpiDeliverySuccess'), fmtPercent(locale, stats.successRate)],
      [t('kpiOnTime'), stats.onTimeRate === null ? '—' : fmtPercent(locale, stats.onTimeRate)]];
    case 'fleet-utilization': {
      const v = data.vehicles || [];
      return [[t('module_vehicles'), num(v.length)], ...byStatusRows(v),
        [t('field_odometer_km'), num(sumBy(v, 'odometer_km'))]];
    }
    case 'fuel': return [[t('field_liters'), num(sumBy(data.fuel_records || [], 'liters'))],
      [t('field_amount'), money(sumBy(data.fuel_records || [], 'amount'))],
      [t('countLabel'), num((data.fuel_records || []).length)]];
    case 'warehouse': return [[t('module_warehouses'), num((data.warehouses || []).length)],
      ...groupBy(data.stock_movements || [], 'movement_type').map((g) => [statusLabel(t)(g.name), num(g.count)]),
      [t('field_quantity'), num(sumBy(data.stock_movements || [], 'quantity'))]];
    case 'profitability': {
      const p = profitability(sumBy(data.billing_records || [], 'total_amount'), sumBy(data.costs || [], 'amount'));
      return [[t('revenue'), money(p.revenue)], [t('costsLabel'), money(p.costs)],
        [t('kpiProfit'), money(p.profit)], [t('kpiMargin'), fmtPercent(locale, p.margin)]];
    }
    case 'billing': return [[t('field_total_amount'), money(sumBy(data.billing_records || [], 'total_amount'))],
      [t('field_paid_amount'), money(sumBy(data.billing_records || [], 'paid_amount'))],
      ...byStatusRows(data.billing_records || [])];
    case 'claims': return [[t('countLabel'), num((data.claims || []).length)],
      [t('field_claimed_amount'), money(sumBy(data.claims || [], 'claimed_amount'))],
      [t('field_approved_amount'), money(sumBy(data.claims || [], 'approved_amount'))],
      ...byStatusRows(data.claims || [])];
    case 'driver-performance': return [[t('module_drivers'), num((data.drivers || []).length)],
      ...byStatusRows(data.drivers || []),
      [t('module_deliveries'), num(deliveries.length)]];
    case 'route-performance': return [[t('module_routes'), num((data.routes || []).length)],
      [t('module_trips'), num((data.trips || []).length)],
      [t('field_distance_km'), num(sumBy(data.trips || [], 'distance_km'))],
      ...byStatusRows(data.trips || [])];
    default: return [];
  }
}
function Reports() {
  const { t, locale } = useCtx();
  const [name, setName] = useState(REPORT_NAMES[0]);
  const [server, setServer] = useState(null); const [busy, setBusy] = useState(false);
  const names = ['shipments', 'deliveries', 'vehicles', 'drivers', 'fuel_records', 'warehouses',
    'stock_movements', 'costs', 'billing_records', 'claims', 'routes', 'trips'];
  const { data, loading, error, reload } = useResources(names);
  const run = async (reportName) => {
    setName(reportName); setBusy(true); setServer(null);
    try {
      const { data: d } = await tryPaths([
        () => api.get(`/reports/${reportName}`),
        () => api.get(`/reports/${reportName.replace(/-/g, '_')}`),
      ]);
      setServer(d);
    } catch (e) { if (!is404(e)) setServer({ __error: errText(t, e) }); }
    finally { setBusy(false); }
  };
  useEffect(() => { run(REPORT_NAMES[0]); /* eslint-disable-next-line */ }, []);
  const table = server && !server.__error ? firstTable(server) : null;
  const flat = server && !server.__error && !table ? flattenObject(server).slice(0, 30) : null;
  const localRows = localReport(name, data, t, locale);
  return (
    <>
      <section className="panel">
        <div className="panel-head"><h3>{t('view_reports')}</h3>
          <span className="muted small">{t('reportNote')}</span></div>
        <div className="tabs">
          {REPORT_NAMES.map((r) => (
            <button key={r} type="button" className={`tab-btn${name === r ? ' active' : ''}`}
              onClick={() => run(r)}>{t(`report_${r.replace(/-/g, '_')}`)}</button>
          ))}
        </div>
        {(loading || busy) && <div className="spinner" aria-label={t('loading')} />}
        <ErrorBanner error={error} onRetry={reload} />
        {server?.__error && <div className="alert alert-error" role="alert">{server.__error}</div>}
        <h4 style={{ marginTop: '1.2rem' }}>{t(`report_${name.replace(/-/g, '_')}`)} ·{' '}
          <span className="muted small">{table || flat ? t('fromServer') : t('computedLocally')}</span></h4>
        {table ? (
          <div className="table-wrap"><table className="data">
            <thead><tr>{Object.keys(table[0]).slice(0, 8).map((k) => <th key={k}>{k}</th>)}</tr></thead>
            <tbody>{table.slice(0, 50).map((row, i) => (
              <tr key={i}>{Object.keys(table[0]).slice(0, 8).map((k) => <td key={k}>{String(row[k] ?? '—')}</td>)}</tr>
            ))}</tbody>
          </table></div>
        ) : (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>{t('metricLabel')}</th><th>{t('valueLabel')}</th></tr></thead>
            <tbody>
              {(flat ? flat.map(([k, v]) => [k, typeof v === 'number' ? fmtNumber(locale, v) : String(v)]) : localRows)
                .map(([k, v], i) => <tr key={i}><td>{k}</td><td><strong>{v}</strong></td></tr>)}
            </tbody>
          </table></div>
        )}
        <button type="button" className="btn btn-ghost btn-sm" style={{ marginTop: '1rem' }}
          onClick={() => downloadText(`${name}.csv`, toCsv(localRows.map(([k, v]) => ({ metric: k, value: v })), ['metric', 'value']))}>
          {t('exportCsv')}
        </button>
      </section>
    </>
  );
}
// ---------------------------------------------------------------- Settings
function Settings() {
  const { t, locale, company, brand, setBrand } = useCtx();
  const { data: config, error: configError } = useFetch(async () => {
    try {
      const { data } = await tryPaths([() => api.get('/config'), () => api.get('/settings'), () => api.get('/settings/hosting')]);
      return data;
    } catch (e) { if (is404(e)) return null; throw e; }
  }, []);
  const { data: license } = useFetch(async () => {
    try {
      const { data } = await tryPaths([() => api.get('/license'), () => api.get('/settings/license'), () => api.get('/hosting/license')]);
      return data;
    } catch (e) { if (is404(e)) return null; throw e; }
  }, []);
  const { data: identity } = useFetch(async () => {
    try { return await fetchIdentityConfig(); } catch (e) { if (is404(e)) return null; throw e; }
  }, []);
  const { data: health } = useFetch(() => api.get('/health'), []);
  const hostingMode = config?.hosting_mode || company?.hosting_mode || license?.hosting_mode || 'cloud';
  const identityUrl = identity ? identityLaunchUrl(identity) : null;
  const kv = (rows) => (
    <dl className="detail-list">
      {rows.filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => (
        <div key={k}><dt>{k}</dt><dd>{String(v)}</dd></div>
      ))}
    </dl>
  );
  return (
    <>
      <section className="panel">
        <h3>{t('settingsCompany')}</h3>
        {kv([[t('companyName'), company?.name || company?.company_name],
          [t('companySlug'), company?.slug || company?.company_slug],
          [t('serverStatus'), health ? t('serverOnline') : t('serverOffline')],
          [t('currencyLabel'), company?.currency || config?.currency]])}
        {configError && <p className="muted small">{t('configUnavailable')}</p>}
      </section>
      <section className="panel">
        <h3>{t('settingsHosting')}</h3>
        <p className="muted small">{t('settingsHostingSub')}</p>
        {kv([[t('hostingCurrent'), hostingMode === 'self_hosted' ? t('hostingSelf') : t('hostingCloud')],
          [t('licencePlan'), license?.plan || config?.plan],
          [t('licenceStatus'), license?.status || config?.license_status],
          [t('licenceExpiry'), license?.expires_at ? fmtDate(locale, license.expires_at) : license?.expiry]])}
        <p className="map-note">{t('licenceNote')}</p>
      </section>
      <section className="panel">
        <h3>{t('settingsIdentity')}</h3>
        <p className="muted small">{t('settingsIdentitySub')}</p>
        {kv([[t('settingsIdentity'), identityUrl ? t('identityEnabled') : t('identityDisabled')],
          [t('identityClient'), identity?.client_id],
          [t('identityIssuer'), identity?.issuer || identity?.issuer_url]])}
      </section>
      <section className="panel">
        <h3>{t('settingsBranding')}</h3>
        <p className="muted small">{t('settingsBrandingSub')}</p>
        <div className="color-row">
          {['#0e7490', '#0d9488', '#1a4a6e', '#d97706', '#be123c'].map((c) => (
            <button key={c} type="button" aria-label={c}
              className={`color-swatch${brand === c ? ' selected' : ''}`}
              style={{ background: c }} onClick={() => setBrand(c)} />
          ))}
        </div>
      </section>
    </>
  );
}
function Team() {
  const { t } = useCtx();
  return (
    <>
      <p className="map-note">{t('teamNote')}</p>
      <ResourceScreen resource="users" />
    </>
  );
}
function FleetExtras() {
  const { t, locale } = useCtx();
  const { data } = useResources(['vehicles', 'drivers', 'documents']);
  const alerts = [
    ...(data.vehicles || []).flatMap((v) => [
      { label: `${v.plate_number || recordTitle(v)} · ${t('field_registration_expiry')}`, date: v.registration_expiry },
      { label: `${v.plate_number || recordTitle(v)} · ${t('field_insurance_expiry')}`, date: v.insurance_expiry },
    ]),
    ...(data.drivers || []).map((d) => ({ label: `${recordTitle(d)} · ${t('field_license_expiry')}`, date: d.license_expiry })),
    ...(data.documents || []).map((d) => ({ label: `${recordTitle(d)} · ${t('field_expiry_date')}`, date: d.expiry_date })),
  ].filter((a) => a.date && (isExpiringSoon(a.date) || isExpired(a.date)))
    .sort((a, b) => new Date(a.date) - new Date(b.date));
  return (
    <section className="panel">
      <h3>🗂 {t('licenceExpiryAlerts')}</h3>
      {alerts.length === 0 ? <p className="muted">{t('noExpiryAlerts')}</p> : (
        <div className="pc-rows">
          {alerts.map((a, i) => (
            <div className="pc-row" key={i}><span className="grow">{a.label}</span>
              <span className={`status-badge ${isExpired(a.date) ? 'bad' : 'warn'}`}>
                {isExpired(a.date) ? t('expiredLabel') : t('expiringSoon')} · {fmtDate(locale, a.date)}
              </span></div>
          ))}
        </div>
      )}
    </section>
  );
}

// ------------------------------------------------------------------- Shell
const NAV_GROUPS = [
  { id: 'main', views: ['dashboard', 'dispatch', 'shipments', 'deliveries'] },
  { id: 'operations', views: ['fleet', 'drivers', 'routes', 'warehouse', 'forwarding'] },
  { id: 'commercial', views: ['customers', 'freight', 'finance', 'documents', 'incidents'] },
  { id: 'admin', views: ['approvals', 'reports', 'organization', 'team', 'settings'] },
];
const VIEW_ICONS = { dashboard: '⌂', dispatch: '🧭', shipments: '📦', deliveries: '✅', fleet: '🚚',
  drivers: '🧑‍✈️', routes: '🛣', warehouse: '🏬', forwarding: '🌐', customers: '🤝', freight: '🧮',
  finance: '💳', documents: '🗂', incidents: '⚠', approvals: '✔', reports: '📊',
  organization: '▦', team: '👥', settings: '⚙' };
function GlobalSearch() {
  const { t, role } = useCtx();
  const [query, setQuery] = useState(''); const [open, setOpen] = useState(false);
  const [records, setRecords] = useState([]);
  useEffect(() => {
    if (!open || query.trim().length < 2) { setRecords([]); return undefined; }
    const timer = setTimeout(async () => {
      const targets = ['shipments', 'customers', 'vehicles', 'drivers', 'quotes']
        .filter((r) => canAccessResource(role, r));
      const results = await Promise.allSettled(targets.map((r) => crudGet(r)));
      const found = [];
      results.forEach((res, i) => {
        if (res.status !== 'fulfilled') return;
        asArray(res.value)
          .filter((row) => JSON.stringify(row).toLowerCase().includes(query.toLowerCase()))
          .slice(0, 4)
          .forEach((row) => found.push({ resource: targets[i], row }));
      });
      setRecords(found.slice(0, 12));
    }, 350);
    return () => clearTimeout(timer);
  }, [query, open, role]);
  const screens = VIEWS.filter((v) => canAccessView(role, v)
    && t(viewKey(v)).toLowerCase().includes(query.toLowerCase()));
  const viewForResource = (r) => Object.entries(VIEW_TABS).find(([, tabs]) => tabs.includes(r))?.[0] || 'dashboard';
  return (
    <div className="search-box">
      <input type="search" placeholder={t('searchPlaceholder')} value={query} aria-label={t('search')}
        onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 200)} />
      {open && query.trim() && (
        <div className="search-results">
          {screens.length > 0 && <><h4>{t('searchScreens')}</h4>
            {screens.map((v) => (
              <button key={v} type="button" className="search-item"
                onMouseDown={() => { navigate(`/app/${v}`); setQuery(''); }}>
                <span aria-hidden="true">{VIEW_ICONS[v]}</span>{t(viewKey(v))}
              </button>
            ))}</>}
          {records.length > 0 && <><h4>{t('searchRecords')}</h4>
            {records.map(({ resource, row }) => (
              <button key={`${resource}-${row.id}`} type="button" className="search-item"
                onMouseDown={() => { navigate(`/app/${viewForResource(resource)}`); setQuery(''); }}>
                <span aria-hidden="true">{MODULES[resource].icon}</span>
                <span>{recordTitle(row)} <span className="muted small">· {t(moduleKey(resource))}</span></span>
              </button>
            ))}</>}
          {screens.length === 0 && records.length === 0 && <p className="muted small" style={{ padding: '.5rem' }}>{t('searchNoResults')}</p>}
        </div>
      )}
    </div>
  );
}
function NotificationsBell() {
  const { t, locale, toast } = useCtx();
  const [open, setOpen] = useState(false);
  const { rows, reload } = useResource('notifications');
  const unread = rows.filter((n) => n.status === 'unread' || n.is_read === false);
  const markAll = async () => {
    try {
      await tryPaths([() => api.post('/notifications/mark-all-read', {}),
        () => api.post('/resources/notifications/mark-all-read', {})]);
    } catch (e) {
      if (!is404(e)) { toast(errText(t, e), true); return; }
      await Promise.allSettled(unread.map((n) => crud('PATCH', 'notifications', n.id, { status: 'read' })));
    }
    reload();
  };
  return (
    <div className="notif-wrap">
      <button type="button" className="icon-btn" aria-label={t('notifications')} onClick={() => setOpen(!open)}>
        🔔{unread.length > 0 && <span className="badge-dot">{unread.length}</span>}
      </button>
      {open && (
        <div className="notif-panel">
          <div className="panel-head"><h3>{t('notifications')}</h3>
            <span className="spacer">
              {unread.length > 0 && <button type="button" className="link" onClick={markAll}>{t('markAllRead')}</button>}
            </span></div>
          {rows.length === 0 ? <p className="muted">{t('noNotifications')}</p>
            : rows.slice(0, 15).map((n) => (
              <div key={n.id} className={`notif-item${n.status === 'unread' ? ' unread' : ''}`}>
                <strong>{n.title || recordTitle(n)}</strong>
                {n.message && <div className="small muted">{n.message}</div>}
                <div className="small muted">{fmtDateTime(locale, n.created_at)}</div>
              </div>
            ))}
          <button type="button" className="link" onClick={() => { setOpen(false); navigate('/app/approvals'); }}>{t('viewAll')}</button>
        </div>
      )}
    </div>
  );
}
function AppShell({ view, children }) {
  const { t, user, company, role, signOut } = useCtx();
  const [menuOpen, setMenuOpen] = useState(false);
  const companyName = company?.name || company?.company_name || t('workspace');
  return (
    <div className="shell">
      {menuOpen && <div className="scrim" onClick={() => setMenuOpen(false)} aria-hidden="true" />}
      <aside className={`sidebar${menuOpen ? ' open' : ''}`}>
        <Logo onClick={() => navigate('/')} />
        <div className="side-company">
          <strong>{companyName}</strong>
          <span>{company?.hosting_mode === 'self_hosted' ? t('hostingSelf') : t('hostingCloud')}</span>
        </div>
        {NAV_GROUPS.map((g) => {
          const views = g.views.filter((v) => canAccessView(role, v));
          if (!views.length) return null;
          const groupLabel = { main: 'navGroupMain', operations: 'navGroupOperations',
            commercial: 'navGroupCommercial', admin: 'navGroupAdmin' }[g.id];
          return (
            <div className="side-group" key={g.id}>
              <div className="side-group-title">{t(groupLabel)}</div>
              {views.map((v) => (
                <button key={v} type="button" className={`side-link${view === v ? ' active' : ''}`}
                  onClick={() => { navigate(`/app/${v}`); setMenuOpen(false); }}>
                  <span className="side-icon" aria-hidden="true">{VIEW_ICONS[v]}</span>{t(viewKey(v))}
                </button>
              ))}
            </div>
          );
        })}
        <div className="side-foot">
          <div className="side-user">
            <span className="avatar">{initials(user?.name || user?.email)}</span>
            <span><strong>{user?.name || user?.email || t('profile')}</strong>
              <span>{t(`role_${role}`) !== `role_${role}` ? t(`role_${role}`) : role}</span></span>
          </div>
          <button type="button" className="side-link" onClick={() => navigate('/track')}>
            <span className="side-icon" aria-hidden="true">📍</span>{t('navTracking')}</button>
          <button type="button" className="side-link" onClick={signOut}>
            <span className="side-icon" aria-hidden="true">⏻</span>{t('signOut')}</button>
        </div>
      </aside>
      <div className="main-col">
        <header className="topbar">
          <button type="button" className="icon-btn menu-btn" aria-label={t('menu')} onClick={() => setMenuOpen(true)}>☰</button>
          <div>
            <h1>{t(viewKey(view))}</h1>
            <div className="sub">{t(`${viewKey(view)}_sub`)}</div>
          </div>
          <GlobalSearch />
          <NotificationsBell />
          <LanguageSelector />
        </header>
        <main className="content">{children}</main>
      </div>
    </div>
  );
}
function Forbidden() {
  const { t } = useCtx();
  return (
    <section className="panel empty-state">
      <span className="empty-icon" aria-hidden="true">🔒</span>
      <h3>{t('forbiddenTitle')}</h3><p>{t('forbiddenSub')}</p>
      <button type="button" className="btn btn-primary" onClick={() => navigate('/app/dashboard')}>{t('dashboard')}</button>
    </section>
  );
}
function ViewContent({ view }) {
  const { t } = useCtx();
  switch (view) {
    case 'dashboard': return <Dashboard />;
    case 'dispatch': return <Dispatch />;
    case 'freight': return (
      <TabsScreen tabs={VIEW_TABS.freight}
        extra={{ label: `🧮 ${t('quoteCalculator')}`, node: <QuoteCalculator /> }} />
    );
    case 'finance': return <Finance />;
    case 'approvals': return <Approvals />;
    case 'reports': return <Reports />;
    case 'settings': return <Settings />;
    case 'team': return <Team />;
    case 'fleet': return <><FleetExtras /><TabsScreen tabs={VIEW_TABS.fleet} /></>;
    default: {
      const tabs = VIEW_TABS[view];
      if (tabs) return <TabsScreen tabs={tabs} />;
      return <Dashboard />;
    }
  }
}

// -------------------------------------------------------------------- Root
export default function App() {
  const [locale, setLocaleState] = useState(() => {
    try { return localStorage.getItem(LOCALE_KEY) || 'ar'; } catch { return 'ar'; }
  });
  const [brand, setBrandState] = useState(() => {
    try { return localStorage.getItem(BRAND_KEY) || '#0e7490'; } catch { return '#0e7490'; }
  });
  const [user, setUser] = useState(null);
  const [company, setCompany] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [route, setRoute] = useState(() => parseHash());
  const [toastState, setToastState] = useState(null);
  const t = useCallback((key) => translate(locale, key), [locale]);
  const toast = useCallback((message, isError = false) => {
    setToastState({ message, isError, at: Date.now() });
    setTimeout(() => setToastState((s) => (s && Date.now() - s.at >= 3400 ? null : s)), 3600);
  }, []);
  const setLocale = useCallback((l) => {
    setLocaleState(l);
    try { localStorage.setItem(LOCALE_KEY, l); } catch { /* noop */ }
  }, []);
  const setBrand = useCallback((c) => {
    setBrandState(c);
    try { localStorage.setItem(BRAND_KEY, c); } catch { /* noop */ }
  }, []);
  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
  }, [locale]);
  useEffect(() => { document.documentElement.style.setProperty('--brand', brand); }, [brand]);
  useEffect(() => {
    const onHash = () => { setRoute(parseHash()); window.scrollTo(0, 0); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const loadMe = useCallback(async () => {
    const data = await api.get('/auth/me');
    const u = extractUser(data) || data;
    setUser(u);
    setCompany(extractCompany(data) || u?.company || u?.tenant || null);
    return u;
  }, []);
  useEffect(() => {
    (async () => {
      if (getToken()) {
        try { await loadMe(); } catch { setToken(null); setUser(null); }
      }
      setAuthChecked(true);
    })();
  }, [loadMe]);
  const onAuth = useCallback(async (data, fallbackCompany) => {
    const token = extractToken(data);
    if (token) setToken(token);
    const u = extractUser(data);
    if (u) setUser(u);
    const c = extractCompany(data);
    if (c || fallbackCompany) setCompany({ ...(fallbackCompany || {}), ...(c || {}) });
    if (token) { try { await loadMe(); } catch { /* keep register/login payload */ } }
  }, [loadMe]);
  const signOut = useCallback(() => {
    setToken(null); setUser(null); setCompany(null); navigate('/');
  }, []);
  const role = normalizeRole(user?.role || user?.roles?.[0]);
  const ctx = useMemo(() => ({ locale, setLocale, t, user, company, role, onAuth, signOut, toast, brand, setBrand }),
    [locale, setLocale, t, user, company, role, onAuth, signOut, toast, brand, setBrand]);
  const { parts, params } = route;
  let page;
  if (parts.length === 0) page = <Landing />;
  else if (parts[0] === 'login') page = <Login />;
  else if (parts[0] === 'register') page = <Register params={params} />;
  else if (parts[0] === 'onboarding') page = <Onboarding params={params} />;
  else if (parts[0] === 'track') page = <PublicTracking initialCode={parts[1] ? decodeURIComponent(parts[1]) : (params.get('code') || '')} />;
  else if (parts[0] === 'sso-callback') page = <SsoCallback params={params} />;
  else if (parts[0] === 'app') {
    const view = VIEWS.includes(parts[1]) ? parts[1] : 'dashboard';
    if (!authChecked) page = <div className="spinner" aria-label={t('loading')} />;
    else if (!user) page = <Login />;
    else page = (
      <AppShell view={view}>
        {canAccessView(role, view) ? <ViewContent view={view} /> : <Forbidden />}
      </AppShell>
    );
  } else page = <Landing />;
  return (
    <Ctx.Provider value={ctx}>
      {page}
      {toastState && (
        <div className={`toast${toastState.isError ? ' error' : ''}`} role="status">{toastState.message}</div>
      )}
    </Ctx.Provider>
  );
}
