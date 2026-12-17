// Module registry for NOVA Logistics.
// Generic tenant CRUD contract: /api/resources/{resource} for every key in
// MODULES except documents/approvals/users, which try the generic path
// first and fall back to their dedicated paths (see RESOURCE_PATHS in App).
// Field types: text | number | date | datetime-local | select | textarea |
// checkbox | email | tel | url | password. `money` formats as currency,
// `sensitive` hides the field from roles without sensitive access.
const T = (name, extra = {}) => ({ name, type: 'text', ...extra });
const N = (name, extra = {}) => ({ name, type: 'number', ...extra });
const M = (name, extra = {}) => ({ name, type: 'number', money: true, ...extra });
const D = (name, extra = {}) => ({ name, type: 'date', ...extra });
const DT = (name, extra = {}) => ({ name, type: 'datetime-local', ...extra });
const TA = (name, extra = {}) => ({ name, type: 'textarea', ...extra });
const S = (name, options, extra = {}) => ({ name, type: 'select', options, ...extra });
const ST = (options) => S('status', options);
const CB = (name) => ({ name, type: 'checkbox' });

export const ROLES = ['owner', 'admin', 'operations_manager', 'dispatcher',
  'warehouse_manager', 'fleet_manager', 'freight_manager', 'finance_manager',
  'customer_service', 'driver', 'auditor'];
const ROLE_ALIASES = {
  super_admin: 'owner', platform_owner: 'owner', company_owner: 'owner', executive: 'owner', ceo: 'owner', director: 'owner',
  administrator: 'admin', system_admin: 'admin', company_admin: 'admin',
  operations: 'operations_manager', ops_manager: 'operations_manager', logistics_manager: 'operations_manager', manager: 'operations_manager', branch_manager: 'operations_manager', supervisor: 'operations_manager',
  dispatch: 'dispatcher', dispatcher_lead: 'dispatcher',
  warehouse: 'warehouse_manager', storekeeper: 'warehouse_manager', inventory_manager: 'warehouse_manager',
  fleet: 'fleet_manager', transport_manager: 'fleet_manager',
  freight: 'freight_manager', forwarding_manager: 'freight_manager',
  finance: 'finance_manager', accountant: 'finance_manager', billing_manager: 'finance_manager',
  support: 'customer_service', agent: 'customer_service', customer_support: 'customer_service',
  courier: 'driver', rider: 'driver',
  readonly: 'auditor', read_only: 'auditor', internal_auditor: 'auditor',
  staff: 'customer_service', user: 'customer_service', member: 'customer_service', employee: 'customer_service',
};
export function normalizeRole(raw) {
  const key = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (ROLES.includes(key)) return key;
  return ROLE_ALIASES[key] || 'customer_service';
}
export function dashboardKind(role) {
  if (['owner', 'admin', 'auditor', 'finance_manager'].includes(role)) return 'executive';
  return 'operations';
}
const ALL = ROLES;
const OPS = ['owner', 'admin', 'operations_manager', 'dispatcher', 'warehouse_manager', 'fleet_manager', 'freight_manager', 'customer_service', 'auditor'];
const LEAD = ['owner', 'admin', 'operations_manager', 'auditor'];
const FIN = ['owner', 'admin', 'operations_manager', 'finance_manager', 'auditor'];
export const VIEW_ACCESS = {
  dashboard: ALL, dispatch: OPS.concat('driver'), shipments: OPS.concat('driver', 'finance_manager'),
  organization: LEAD.concat('finance_manager'),
  customers: OPS.concat('finance_manager'),
  fleet: ['owner', 'admin', 'operations_manager', 'fleet_manager', 'dispatcher', 'auditor'],
  drivers: ['owner', 'admin', 'operations_manager', 'fleet_manager', 'dispatcher', 'auditor'],
  routes: OPS.concat('driver'),
  warehouse: ['owner', 'admin', 'operations_manager', 'warehouse_manager', 'dispatcher', 'auditor'],
  freight: ['owner', 'admin', 'operations_manager', 'freight_manager', 'finance_manager', 'customer_service', 'auditor'],
  forwarding: ['owner', 'admin', 'operations_manager', 'freight_manager', 'auditor'],
  deliveries: OPS.concat('driver'),
  finance: FIN, documents: OPS.concat('finance_manager'),
  incidents: OPS.concat('finance_manager', 'driver'),
  approvals: ALL, reports: LEAD.concat('finance_manager', 'freight_manager', 'warehouse_manager', 'fleet_manager'),
  team: ['owner', 'admin', 'operations_manager'], settings: ['owner', 'admin'],
};
export const RESOURCE_ACCESS = {
  branches: ALL, departments: ALL, customers: OPS.concat('finance_manager'),
  suppliers: OPS.concat('finance_manager'), contracts: FIN.concat('freight_manager'),
  pricing_agreements: FIN.concat('freight_manager', 'customer_service'),
  shipments: OPS.concat('driver', 'finance_manager'), packages: OPS.concat('driver'),
  transport_orders: OPS.concat('driver'), vehicles: VIEW_ACCESS.fleet,
  maintenance_records: VIEW_ACCESS.fleet, fuel_records: VIEW_ACCESS.fleet.concat('finance_manager'),
  drivers: VIEW_ACCESS.drivers, routes: OPS.concat('driver'), trips: OPS.concat('driver'),
  warehouses: VIEW_ACCESS.warehouse, stock_movements: VIEW_ACCESS.warehouse,
  rate_cards: VIEW_ACCESS.freight, quotes: VIEW_ACCESS.freight,
  forwarding_records: VIEW_ACCESS.forwarding, deliveries: OPS.concat('driver'),
  returns: OPS.concat('driver'), costs: FIN, billing_records: FIN,
  incidents: OPS.concat('driver', 'finance_manager'), claims: FIN.concat('customer_service'),
  notifications: ALL, documents: OPS.concat('finance_manager'), approvals: ALL,
  users: ['owner', 'admin', 'operations_manager'],
};
export const canAccessView = (role, view) => !VIEW_ACCESS[view] || VIEW_ACCESS[view].includes(role);
export const canAccessResource = (role, r) => !RESOURCE_ACCESS[r] || RESOURCE_ACCESS[r].includes(role);
export const SENSITIVE_ROLES = ['owner', 'admin', 'finance_manager', 'operations_manager'];
export const canSeeSensitive = (role) => SENSITIVE_ROLES.includes(role);
export function canWrite(role, resource) {
  if (role === 'auditor') return false;
  if (role === 'driver') return ['deliveries', 'returns', 'incidents', 'notifications', 'fuel_records'].includes(resource);
  if (role === 'customer_service') return ['shipments', 'packages', 'customers', 'quotes', 'returns', 'incidents', 'notifications', 'documents'].includes(resource);
  if (role === 'finance_manager') return ['costs', 'billing_records', 'claims', 'contracts', 'pricing_agreements', 'rate_cards', 'quotes', 'notifications', 'documents', 'approvals'].includes(resource);
  if (role === 'warehouse_manager') return ['warehouses', 'stock_movements', 'packages', 'shipments', 'returns', 'notifications', 'documents', 'incidents'].includes(resource);
  if (role === 'fleet_manager') return ['vehicles', 'maintenance_records', 'fuel_records', 'drivers', 'routes', 'trips', 'notifications', 'documents', 'incidents'].includes(resource);
  if (role === 'freight_manager') return ['rate_cards', 'quotes', 'forwarding_records', 'contracts', 'pricing_agreements', 'shipments', 'suppliers', 'notifications', 'documents'].includes(resource);
  if (role === 'dispatcher') return ['shipments', 'packages', 'transport_orders', 'routes', 'trips', 'deliveries', 'returns', 'notifications', 'incidents'].includes(resource);
  return canAccessResource(role, resource);
}

const CITIES = () => [T('origin_city'), T('destination_city')];
export const MODULES = {
  branches: { group: 'organization', icon: '⌂', fields: [T('name', { required: true }), T('code'), T('city'), T('country'), T('manager_name'), T('phone', { type: 'tel' }), T('email', { type: 'email' }), ST(['active', 'inactive']), TA('address'), TA('notes')] },
  departments: { group: 'organization', icon: '▦', fields: [T('name', { required: true }), T('code'), N('branch_id'), T('manager_name'), ST(['active', 'inactive']), TA('description')] },
  customers: { group: 'commercial', icon: '🤝', fields: [T('name', { required: true }), T('code'), S('customer_type', ['business', 'individual', 'government']), T('contact_name'), T('email', { type: 'email' }), T('phone', { type: 'tel' }), T('city'), T('country'), T('tax_id', { sensitive: true }), M('credit_limit', { sensitive: true }), N('payment_terms_days'), ST(['active', 'inactive', 'suspended']), TA('address'), TA('notes')] },
  suppliers: { group: 'commercial', icon: '🏭', fields: [T('name', { required: true }), T('code'), S('supplier_type', ['carrier', 'agent', 'warehouse', 'fuel', 'maintenance', 'other']), T('contact_name'), T('email', { type: 'email' }), T('phone', { type: 'tel' }), T('city'), T('country'), ST(['active', 'inactive', 'suspended']), TA('address'), TA('notes')] },
  contracts: { group: 'commercial', icon: '§', fields: [T('title', { required: true }), T('contract_number'), N('customer_id'), N('supplier_id'), S('contract_type', ['transport', 'warehousing', 'freight', 'service', 'other']), ST(['draft', 'active', 'expired', 'terminated', 'renewed']), D('start_date'), D('end_date'), M('value_amount', { sensitive: true }), T('currency'), TA('terms'), TA('notes')] },
  pricing_agreements: { group: 'commercial', icon: '🏷', fields: [T('name', { required: true }), N('customer_id'), ...CITIES(), S('mode', ['road', 'air', 'sea', 'rail', 'courier', 'multimodal']), M('base_rate'), M('rate_per_kg'), T('currency'), D('valid_from'), D('valid_until'), ST(['draft', 'active', 'expired', 'cancelled']), TA('notes')] },
  shipments: { group: 'operations', icon: '📦', actions: ['transition', 'tracking'], fields: [T('reference'), T('tracking_number'), N('customer_id'), S('mode', ['road', 'air', 'sea', 'rail', 'courier', 'multimodal']), S('service_level', ['standard', 'express', 'same_day', 'economy']), ...CITIES(), T('origin_country'), T('destination_country'), T('sender_name'), T('receiver_name'), T('receiver_phone', { type: 'tel' }), N('weight_kg'), N('volume_cbm'), N('packages_count'), M('declared_value'), M('freight_amount'), T('currency'), ST(['draft', 'booked', 'picked_up', 'in_transit', 'at_hub', 'out_for_delivery', 'delivered', 'failed_delivery', 'returned', 'on_hold', 'cancelled']), DT('pickup_at'), DT('estimated_delivery_at'), DT('delivered_at'), TA('origin_address'), TA('destination_address'), TA('description'), TA('notes')] },
  packages: { group: 'operations', icon: '🧱', fields: [T('label_code'), N('shipment_id', { required: true }), T('description'), N('weight_kg'), N('length_cm'), N('width_cm'), N('height_cm'), N('quantity'), CB('fragile'), CB('hazardous'), ST(['pending', 'packed', 'in_transit', 'delivered', 'damaged', 'lost', 'returned']), TA('notes')] },
  transport_orders: { group: 'operations', icon: '🧭', actions: ['assign'], fields: [T('reference'), N('shipment_id'), N('customer_id'), N('driver_id'), N('vehicle_id'), N('route_id'), ...CITIES(), DT('scheduled_at'), DT('completed_at'), N('distance_km'), M('amount'), T('currency'), ST(['pending', 'assigned', 'in_progress', 'completed', 'cancelled', 'failed']), TA('notes')] },
  vehicles: { group: 'fleet', icon: '🚚', fields: [T('plate_number', { required: true }), T('code'), S('vehicle_type', ['truck', 'van', 'pickup', 'motorcycle', 'trailer', 'refrigerated', 'tanker', 'other']), T('make'), T('model'), N('year'), N('capacity_kg'), N('capacity_cbm'), N('odometer_km'), N('branch_id'), D('registration_expiry'), D('insurance_expiry'), ST(['available', 'on_trip', 'maintenance', 'inactive', 'retired']), TA('notes')] },
  maintenance_records: { group: 'fleet', icon: '🔧', fields: [N('vehicle_id', { required: true }), S('maintenance_type', ['scheduled', 'repair', 'inspection', 'tires', 'oil', 'other']), D('service_date'), D('next_service_date'), N('odometer_km'), T('provider'), M('cost_amount'), T('currency'), ST(['scheduled', 'in_progress', 'completed', 'cancelled']), TA('description'), TA('notes')] },
  fuel_records: { group: 'fleet', icon: '⛽', fields: [N('vehicle_id', { required: true }), N('driver_id'), D('fuel_date'), N('liters'), M('amount'), T('currency'), N('odometer_km'), T('station'), ST(['recorded', 'approved', 'rejected']), TA('notes')] },
  drivers: { group: 'fleet', icon: '🧑‍✈️', fields: [T('name', { required: true }), T('code'), T('phone', { type: 'tel' }), T('email', { type: 'email' }), T('license_number', { sensitive: true }), S('license_type', ['car', 'truck', 'heavy_truck', 'motorcycle', 'bus']), D('license_expiry'), N('branch_id'), N('vehicle_id'), ST(['available', 'on_trip', 'off_duty', 'suspended', 'inactive']), TA('address'), TA('notes')] },
  routes: { group: 'operations', icon: '🛣', fields: [T('name', { required: true }), T('code'), ...CITIES(), N('distance_km'), N('estimated_hours'), N('branch_id'), ST(['active', 'inactive', 'seasonal']), TA('stops_summary'), TA('notes')] },
  trips: { group: 'operations', icon: '🗺', fields: [T('reference'), N('route_id'), N('driver_id'), N('vehicle_id'), DT('departure_at'), DT('arrival_at'), N('distance_km'), N('fuel_liters'), M('trip_cost'), T('currency'), ST(['planned', 'dispatched', 'in_progress', 'completed', 'cancelled', 'delayed']), TA('notes')] },
  warehouses: { group: 'warehouse', icon: '🏬', fields: [T('name', { required: true }), T('code'), T('city'), T('country'), N('branch_id'), N('capacity_sqm'), T('manager_name'), T('phone', { type: 'tel' }), ST(['active', 'inactive', 'full']), TA('address'), TA('notes')] },
  stock_movements: { group: 'warehouse', icon: '🔀', fields: [T('reference'), N('warehouse_id', { required: true }), N('shipment_id'), S('movement_type', ['inbound', 'outbound', 'transfer', 'adjustment', 'damage', 'return']), T('item_name'), T('sku'), N('quantity'), N('weight_kg'), DT('moved_at'), ST(['pending', 'completed', 'cancelled']), TA('notes')] },
  rate_cards: { group: 'freight', icon: '💱', fields: [T('name', { required: true }), S('mode', ['road', 'air', 'sea', 'rail', 'courier', 'multimodal']), ...CITIES(), M('base_rate'), M('rate_per_kg'), M('rate_per_cbm'), M('min_charge'), N('transit_days'), T('currency'), D('valid_from'), D('valid_until'), ST(['draft', 'active', 'expired', 'archived']), TA('notes')] },
  quotes: { group: 'freight', icon: '🧮', actions: ['convert'], fields: [T('reference'), N('customer_id'), S('mode', ['road', 'air', 'sea', 'rail', 'courier', 'multimodal']), ...CITIES(), N('weight_kg'), N('volume_cbm'), N('packages_count'), M('amount'), T('currency'), D('valid_until'), ST(['draft', 'sent', 'accepted', 'rejected', 'expired', 'converted']), TA('notes')] },
  forwarding_records: { group: 'freight', icon: '🌐', fields: [T('reference'), N('shipment_id'), N('supplier_id'), S('mode', ['air', 'sea', 'road', 'rail', 'multimodal']), T('carrier_name'), T('booking_reference'), T('container_number'), T('vessel_or_flight'), T('port_of_loading'), T('port_of_discharge'), D('etd'), D('eta'), M('freight_cost'), T('currency'), ST(['booked', 'in_transit', 'arrived', 'cleared', 'delivered', 'on_hold', 'cancelled']), TA('notes')] },
  deliveries: { group: 'operations', icon: '✅', actions: ['pod', 'fail', 'redeliver'], fields: [T('reference'), N('shipment_id'), N('driver_id'), N('vehicle_id'), T('receiver_name'), T('receiver_phone', { type: 'tel' }), DT('scheduled_at'), DT('delivered_at'), S('pod_method', ['signature', 'photo', 'otp', 'id_check', 'none']), T('pod_recipient'), TA('failure_reason'), N('attempts'), ST(['pending', 'assigned', 'out_for_delivery', 'delivered', 'failed', 'rescheduled', 'returned', 'cancelled']), TA('address'), TA('notes')] },
  returns: { group: 'operations', icon: '↩', actions: ['authorize'], fields: [T('reference'), N('shipment_id'), N('customer_id'), S('reason', ['damaged', 'wrong_item', 'refused', 'undeliverable', 'customer_request', 'other']), DT('requested_at'), DT('received_at'), M('refund_amount'), T('currency'), ST(['requested', 'authorized', 'in_transit', 'received', 'inspected', 'refunded', 'rejected', 'cancelled']), TA('notes')] },
  costs: { group: 'finance', icon: '🧾', fields: [T('reference'), N('shipment_id'), N('trip_id'), N('vehicle_id'), S('cost_type', ['fuel', 'tolls', 'driver', 'maintenance', 'handling', 'customs_broker', 'insurance', 'other']), M('amount'), T('currency'), D('cost_date'), T('supplier_name'), ST(['recorded', 'approved', 'paid', 'rejected']), TA('notes')] },
  billing_records: { group: 'finance', icon: '💳', fields: [T('invoice_number'), N('customer_id'), N('shipment_id'), M('subtotal'), M('tax_amount'), M('total_amount'), M('paid_amount'), T('currency'), D('issue_date'), D('due_date'), ST(['draft', 'issued', 'partially_paid', 'paid', 'overdue', 'cancelled', 'refunded']), TA('notes')] },
  incidents: { group: 'risk', icon: '⚠', fields: [T('reference'), N('shipment_id'), N('vehicle_id'), N('driver_id'), S('incident_type', ['accident', 'damage', 'loss', 'theft', 'delay', 'breakdown', 'other']), S('severity', ['low', 'medium', 'high', 'critical']), DT('occurred_at'), T('location'), ST(['open', 'investigating', 'resolved', 'closed', 'escalated']), TA('description'), TA('resolution')] },
  claims: { group: 'risk', icon: '🛡', fields: [T('reference'), N('shipment_id'), N('customer_id'), N('incident_id'), S('claim_type', ['damage', 'loss', 'delay', 'overcharge', 'other']), M('claimed_amount'), M('approved_amount'), T('currency'), D('filed_date'), ST(['submitted', 'under_review', 'approved', 'rejected', 'paid', 'closed']), TA('description'), TA('notes')] },
  notifications: { group: 'admin', icon: '🔔', fields: [T('title', { required: true }), TA('message'), S('channel', ['in_app', 'email', 'sms', 'whatsapp']), ST(['unread', 'read', 'sent', 'failed']), T('recipient_name'), TA('link')] },
  documents: { group: 'admin', icon: '🗂', fields: [T('title', { required: true }), S('category', ['bill_of_lading', 'air_waybill', 'packing_list', 'commercial_invoice', 'pod', 'contract', 'customs', 'insurance', 'other']), N('shipment_id'), N('customer_id'), T('document_number'), D('issue_date'), D('expiry_date'), T('file_url', { type: 'url' }), ST(['draft', 'active', 'expired', 'archived']), TA('description')] },
  approvals: { group: 'admin', icon: '✔', actions: ['approve', 'reject'], fields: [T('title', { required: true }), S('entity_type', ['shipment', 'quote', 'cost', 'claim', 'return', 'contract', 'other']), N('entity_id'), M('amount'), T('currency'), T('requested_by'), T('approver_name'), ST(['pending', 'approved', 'rejected', 'cancelled']), TA('notes')] },
  users: { group: 'admin', icon: '👥', fields: [T('name', { required: true }), T('email', { type: 'email', required: true }), T('password', { type: 'password' }), S('role', ROLES), N('branch_id'), T('phone', { type: 'tel' }), ST(['active', 'inactive', 'pending', 'suspended']), TA('notes')] },
};
export const RESOURCE_NAMES = Object.keys(MODULES);
export const CONTRACT_RESOURCES = RESOURCE_NAMES.filter((r) => !['documents', 'approvals', 'users'].includes(r));
export const GROUPS = [
  { id: 'organization', resources: ['branches', 'departments'] },
  { id: 'commercial', resources: ['customers', 'suppliers', 'contracts', 'pricing_agreements'] },
  { id: 'operations', resources: ['shipments', 'packages', 'transport_orders', 'routes', 'trips', 'deliveries', 'returns'] },
  { id: 'fleet', resources: ['vehicles', 'maintenance_records', 'fuel_records', 'drivers'] },
  { id: 'warehouse', resources: ['warehouses', 'stock_movements'] },
  { id: 'freight', resources: ['rate_cards', 'quotes', 'forwarding_records'] },
  { id: 'finance', resources: ['costs', 'billing_records'] },
  { id: 'risk', resources: ['incidents', 'claims'] },
  { id: 'admin', resources: ['documents', 'approvals', 'notifications', 'users'] },
];
export const VIEWS = ['dashboard', 'dispatch', 'shipments', 'customers', 'fleet', 'drivers', 'routes',
  'warehouse', 'freight', 'forwarding', 'deliveries', 'finance', 'documents', 'incidents',
  'approvals', 'reports', 'organization', 'team', 'settings'];
export const VIEW_TABS = {
  shipments: ['shipments', 'packages', 'transport_orders'],
  customers: ['customers', 'suppliers', 'contracts', 'pricing_agreements'],
  fleet: ['vehicles', 'maintenance_records', 'fuel_records'],
  drivers: ['drivers'],
  routes: ['routes', 'trips'],
  warehouse: ['warehouses', 'stock_movements'],
  freight: ['rate_cards', 'quotes'],
  forwarding: ['forwarding_records'],
  deliveries: ['deliveries', 'returns'],
  finance: ['costs', 'billing_records'],
  documents: ['documents'],
  incidents: ['incidents', 'claims'],
  organization: ['branches', 'departments'],
  team: ['users'],
};
export const SHIPMENT_STATUSES = ['draft', 'booked', 'picked_up', 'in_transit', 'at_hub',
  'out_for_delivery', 'delivered', 'failed_delivery', 'returned', 'on_hold', 'cancelled'];
export const REPORT_NAMES = ['shipments', 'delivery-performance', 'fleet-utilization', 'fuel',
  'warehouse', 'profitability', 'billing', 'claims', 'driver-performance', 'route-performance'];
