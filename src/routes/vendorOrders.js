const router = require('express').Router();
const { z } = require('zod');
const Shipment = require('../models/Shipment');
const validate = require('../middleware/validate');
const { protect } = require('../middleware/auth');
const { requireVendor } = require('../middleware/vendor');
const HttpError = require('../utils/httpError');
const { moveShipment, MAX_CODE_TRIES } = require('../services/shipments');
const { grossOf } = require('../services/wallet');
const Order = require('../models/Order');
const { notifyAdmins } = require('../services/notifications');
const { PAGE_SIZE, pageOf, pagesFor } = require('../utils/paging');

router.use(protect, requireVendor);

const OPEN = ['placed', 'confirmed', 'packed', 'shipped'];

const row = (s) => ({
  id: s._id,
  orderNumber: s.order?.orderNumber,
  status: s.status,
  createdAt: s.createdAt,
  estimatedDelivery: s.estimatedDelivery,
  items: s.items,
  itemsTotal: grossOf(s),
  // The vendor needs these to ship the order.
  address: s.order?.address,
  // Who delivers it. A vendor who delivers must give courier details when shipping, and the customer's code when delivering.
  fulfilledBy: s.fulfilledBy,
  deliveryFee: s.deliveryFee,
  delivery: s.delivery,
  deliveredBy: s.deliveredBy,
  codeTriesLeft: Math.max(0, MAX_CODE_TRIES - (s.codeAttempts ?? 0)),
  dispute: s.dispute?.status ? { status: s.dispute.status, reason: s.dispute.reason } : undefined,
  returnOpen: s.returnOpen || undefined,
  returnedAmount: s.returnedAmount || undefined,
  // What the vendor earns from it, and when it can be paid out. The delivery code is never sent to the vendor.
  earning: s.earning?.net !== undefined ? { net: s.earning.net, commission: s.earning.commission, releaseAt: s.earning.releaseAt, releasedAt: s.earning.releasedAt } : undefined,
});

// The vendor's own shipments. A vendor never sees another vendor's orders.
router.get('/orders', async (req, res) => {
  const filter = String(req.query.filter ?? 'open');
  const mine = { vendor: req.vendor._id };
  const wanted = filter === 'open' ? { ...mine, status: { $in: OPEN } } : filter === 'done' ? { ...mine, status: { $nin: OPEN } } : mine;
  const page = pageOf(req);
  const [shown, total, open, toConfirm] = await Promise.all([
    Shipment.find(wanted)
      .populate('order', 'orderNumber address')
      .sort({ createdAt: -1 })
      .skip((page - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE),
    Shipment.countDocuments(wanted),
    Shipment.countDocuments({ ...mine, status: { $in: OPEN } }),
    Shipment.countDocuments({ ...mine, status: 'placed' }),
  ]);
  res.json({ shipments: shown.map(row), counts: { open, toConfirm }, page, pages: pagesFor(total), total });
});

const statusSchema = z.object({
  status: z.enum(['confirmed', 'packed', 'shipped', 'delivered', 'cancelled']),
  // When shipping an order the vendor delivers themselves: who is carrying it.
  courierName: z.string().trim().max(80).optional(),
  courierPhone: z.string().trim().max(20).optional(),
  note: z.string().trim().max(300).optional(),
  // When marking it delivered: the 6-digit code the customer gives the person delivering.
  code: z.string().trim().regex(/^\d{6}$/, 'The code is 6 digits').optional(),
});

// Vendors confirm, pack and ship. Delivery pays the vendor, so it is protected:
//   - When Square Market delivers, only Square Market marks it delivered.
//   - When the vendor delivers, they must enter the customer's 6-digit code (or the customer confirms it themselves).
router.patch('/shipments/:id/status', validate(statusSchema), async (req, res) => {
  const shipment = await Shipment.findOne({ _id: req.params.id, vendor: req.vendor._id });
  if (!shipment) throw new HttpError(404, 'Shipment not found');

  const { status } = req.body;
  if (shipment.dispute?.status === 'open') throw new HttpError(409, 'The customer reported a problem with this order. Square Market will contact you');
  if (status === 'cancelled' && !['placed', 'confirmed', 'packed'].includes(shipment.status)) {
    throw new HttpError(409, 'A shipment that is already on its way cannot be cancelled. Contact Square Market');
  }
  const mine = shipment.fulfilledBy === 'vendor';
  // When Square Market delivers, the vendor's job ends at "packed": it tells Square Market the order is ready to collect,
  // and Square Market ships it and updates the customer.
  if (status === 'shipped' && !mine) {
    throw new HttpError(403, 'Square Market collects and delivers this order. Mark it packed, and Square Market will take it from there');
  }
  await moveShipment(shipment, status, mine ? ['confirmed', 'packed', 'shipped', 'delivered', 'cancelled'] : ['confirmed', 'packed', 'cancelled'], {
    by: 'vendor',
    delivery: { courierName: req.body.courierName, courierPhone: req.body.courierPhone, note: req.body.note },
    code: req.body.code,
  });

  if (status === 'packed' && !mine) {
    const order = await Order.findById(shipment.order).select('orderNumber');
    notifyAdmins({
      type: 'admin_ready_to_collect',
      title: 'Ready to collect',
      body: `${req.vendor.businessName} has packed order ${order?.orderNumber}. Collect it and ship it to the customer.`,
      link: `/orders/${order?.orderNumber}`,
    });
  }

  // A paid package also records a refund (see moveShipment). Square Market is told who cancelled either way.
  if (status === 'cancelled') {
    const order = await Order.findById(shipment.order).select('orderNumber');
    notifyAdmins({
      type: 'admin_vendor_cancelled',
      title: 'A vendor cancelled a package',
      body: `${req.vendor.businessName} cancelled their items in order ${order?.orderNumber}.`,
      link: `/orders/${order?.orderNumber}`,
    });
  }
  res.json({ shipment });
});

module.exports = router;
