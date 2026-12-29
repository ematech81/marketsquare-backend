const AuditLog = require('../models/AuditLog');

// First match wins. Anything not listed is still logged, under its method and path.
const ACTIONS = [
  ['PATCH', /^vendors\/[^/]+\/commission$/, 'Changed a vendor’s commission'],
  ['PATCH', /^customers\/[^/]+\/status$/, 'Suspended or reinstated an account'],
  ['PATCH', /^vendors\/[^/]+\/status$/, 'Changed a vendor’s status'],
  ['PATCH', /^vendors\/[^/]+\/listing-review$/, 'Changed a vendor’s listing review'],
  ['PATCH', /^vendors\/[^/]+\/delivery$/, 'Changed a vendor’s delivery'],
  ['POST', /^categories$/, 'Added a category'],
  ['PUT', /^categories\//, 'Edited a category'],
  ['DELETE', /^categories\//, 'Deleted a category'],
  ['POST', /^products$/, 'Added a product'],
  ['PATCH', /^products\/[^/]+\/review$/, 'Reviewed a product'],
  ['PUT', /^products\//, 'Edited a product'],
  ['DELETE', /^products\//, 'Deleted a product'],
  ['POST', /^orders\/[^/]+\/cancel$/, 'Cancelled an order'],
  ['POST', /^orders\/[^/]+\/refund$/, 'Marked a refund as sent'],
  ['DELETE', /^orders\//, 'Deleted an order'],
  ['PATCH', /^shipments\/[^/]+\/status$/, 'Moved a shipment'],
  ['POST', /^shipments\/[^/]+\/dispute$/, 'Decided a reported problem'],
  ['POST', /^shipments\/[^/]+\/reverse-credit$/, 'Took back a vendor’s earnings'],
  ['POST', /^returns\/[^/]+\/decision$/, 'Decided a return'],
  ['POST', /^returns\/[^/]+\/receive$/, 'Received returned items'],
  ['PATCH', /^payouts\//, 'Updated a payout'],
  ['PUT', /^settings$/, 'Changed store settings'],
  ['PUT', /^delivery-zones$/, 'Changed delivery fees'],
  ['POST', /^banners/, 'Added a banner'],
  ['PUT', /^banners/, 'Edited a banner'],
  ['PATCH', /^banners/, 'Edited a banner'],
  ['DELETE', /^banners/, 'Deleted a banner'],
];
const SECRET = /password|code|token|secret|account|idnumber|signature/i;

const describe = (method, path) => ACTIONS.find(([m, re]) => m === method && re.test(path))?.[2] ?? `${method} ${path}`;

// A short record of what was sent, with anything sensitive left out.
function summarise(body) {
  if (!body || typeof body !== 'object') return undefined;
  const text = JSON.stringify(body, (k, v) => (SECRET.test(k) ? undefined : v));
  return text === '{}' ? undefined : text.slice(0, 500);
}

// Never lets a logging problem break the action itself.
const record = (req, user, action, details) =>
  AuditLog.create({ actor: user._id, actorEmail: user.email, action, details, path: req.originalUrl.split('?')[0], ip: req.ip }).catch((err) =>
    console.error('Activity log failed:', action, err.message)
  );

// Records every change an admin makes, once it has succeeded.
function auditAdmin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const path = req.path.replace(/^\/|\/$/g, '');
  res.on('finish', () => {
    // Signing an upload is not a change to the store.
    if (req.user?.role !== 'admin' || res.statusCode >= 400 || path === 'uploads/sign') return;
    record(req, req.user, describe(req.method, path), summarise(req.body));
  });
  next();
}

module.exports = { auditAdmin, record };
