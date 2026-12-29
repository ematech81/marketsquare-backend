const router = require('express').Router();
const crypto = require('crypto');
const { z } = require('zod');
const Order = require('../models/Order');
const Shipment = require('../models/Shipment');
const ReturnRequest = require('../models/ReturnRequest');
const returns = require('../services/returns');
const { quoteCart } = require('../services/delivery');
const validate = require('../middleware/validate');
const { protect } = require('../middleware/auth');
const { readCart } = require('../services/cart');
const korapay = require('../services/korapay');
const { checkPayment, markPaymentFailed } = require('../services/payments');
const { reserveStock, releaseHoldsOfUser } = require('../services/stock');
const { atomically } = require('../utils/atomic');
const { placeCodOrder } = require('../services/orders');
const { moveShipment } = require('../services/shipments');
const { openDispute } = require('../services/disputes');
const { progressOf: orderProgress, LABEL } = require('../services/orderProgress');
const { whyNotCancellable, cancelOrder } = require('../services/cancellation');
const { getStoreSettings } = require('../services/storeSettings');
const { webUrl, minOrderAmount } = require('../config/env');
const states = require('../utils/nigeriaStates');
const HttpError = require('../utils/httpError');
const { checkoutLimiter } = require('../middleware/rateLimit');
const fields = require('../utils/fields');
const { assertCodMessageLimit } = require('../services/messageLimits');
const { assertVerifiedEmail } = require('../services/verification');

router.use(protect);

const checkoutSchema = z.object({
  address: z.object({
    fullName: fields.name('Enter the receiver\'s name'),
    phone: z.string().trim().regex(/^(\+234|0)\d{10}$/, 'Enter a valid Nigerian phone number'),
    street: fields.text(5, 200, 'Enter the street address'),
    city: fields.text(2, 80, 'Enter your city'),
    state: z.enum(states, { message: 'Choose your state' }),
    landmark: z.string().trim().max(150, 'Keep the landmark under 150 characters').optional(),
  }),
  email: fields.email.optional(),
  paymentMethod: z.enum(['online', 'cod'], { message: 'Choose how you want to pay' }).default('online'),
  // Needed when the cart has 18+ items: the buyer says they are 18 or older.
  ageConfirmed: z.boolean().optional(),
});

// A customer can have this many pay-on-delivery orders waiting to be delivered. It stops someone from reserving
// stock with orders they never intend to take.
const MAX_OPEN_COD_ORDERS = 3;

const orderNumber = () => `SM-${crypto.randomInt(10000000, 99999999)}`;

// What the customer sees of an order: ONE order moving along, however many vendors it came from. Vendor names, what
// vendors earn and Square Market's own notes are left out. The packages are listed only because some have a delivery
// code or a button on them, and they are numbered, not named.
const view = async (order) => {
  const shipments = await Shipment.find({ order: order._id });
  const requests = await ReturnRequest.find({ order: order._id }).sort({ createdAt: -1 });
  const o = order.toObject();
  delete o.checkoutReference;
  delete o.deliveries;
  delete o.needsAttention;
  delete o.stockHeld;
  o.items = o.items.map(({ vendor, ...line }) => line);

  const why = await whyNotCancellable(order);
  const live = shipments.filter((x) => x.status !== 'cancelled');
  const cancelled = order.paymentStatus === 'cancelled' || (Boolean(order.cancelledAt) && live.length === 0);

  return {
    ...o,
    progress: orderProgress(shipments),
    // Whether the "Cancel order" button shows, and why not when it does not.
    canCancel: why === null,
    cancelBlockedReason: why ?? undefined,
    // A cancelled (or never paid) order can be taken off the customer's list.
    canDelete: cancelled || order.paymentStatus === 'failed',
    shipments: shipments.map((sh, i) => {
      const p = sh.toObject();
      // What the vendor earns and the wrong-code counter are not the customer's business. The delivery code is shown
      // only while the package is on its way, because that is when the customer needs it.
      const open = p.dispute?.status === 'open';
      const flags = {
        // "I received my order" works once it has shipped. "Report a problem" works until the vendor's money is released.
        canConfirm: p.status === 'shipped' && !open,
        canReport: ['shipped', 'delivered'].includes(p.status) && !open && p.dispute?.status !== 'refunded' && !p.earning?.releasedAt && !p.returnOpen,
        canReturn: returns.whyNotReturnable(order, sh, requests) === null,
        returnBy: returns.returnBy(sh) ?? undefined,
        returnable: returns.remaining(sh, requests),
        returns: requests
          .filter((r) => String(r.shipment) === String(sh._id))
          .map((r) => ({
            id: r._id,
            status: r.status,
            reason: returns.REASONS[r.reason],
            items: r.items.map((i) => ({ title: i.title, quantity: i.quantity })),
            note: r.decisionNote,
            refundAmount: r.refundAmount,
          })),
      };
      delete p.earning;
      delete p.codeAttempts;
      delete p.refundRecordedAt;
      delete p.returnOpen;
      delete p.returnedAmount;
      delete p.vendor;
      if (p.dispute) p.dispute = { status: p.dispute.status, reason: p.dispute.reason, openedAt: p.dispute.openedAt };
      if (p.status !== 'shipped') delete p.deliveryCode;
      return { ...p, ...flags, package: i + 1 };
    }),
  };
};

router.post('/checkout', checkoutLimiter, validate(checkoutSchema), async (req, res) => {
  const cod = req.body.paymentMethod === 'cod';
  const prefix = process.env.KORAPAY_PREFIX;
  if (!cod && (!prefix || !/^[A-Z]{3,4}$/.test(prefix))) throw new HttpError(503, 'Payments are not set up yet');
  const currency = process.env.KORAPAY_CURRENCY || 'NGN';

  // Checking out again gives up on any earlier unpaid attempt, so its items are free for this one.
  await releaseHoldsOfUser(req.user._id);
  const cart = await readCart(req.user._id);
  if (cart.items.length === 0) throw new HttpError(400, 'Your cart is empty');
  const problem = cart.items.find((i) => i.issue);
  if (problem) throw new HttpError(409, `${problem.product.title}: ${problem.issue}. Update your cart to continue`);

  if (cart.subtotal < minOrderAmount) {
    const short = minOrderAmount - cart.subtotal;
    throw new HttpError(400, `The minimum order is ₦${minOrderAmount.toLocaleString('en-NG')}. Add ₦${short.toLocaleString('en-NG')} more to check out`);
  }

  const { address } = req.body;
  // Items for adults only (like wine). The buyer must confirm their age, and the delivery person checks ID.
  const adultOnly = cart.items.some((i) => i.product.ageRestricted);
  if (adultOnly && req.body.ageConfirmed !== true) {
    throw new HttpError(400, 'ageConfirmed: Your cart has items for adults only (18+). Please confirm you are 18 or older to continue');
  }
  // One delivery fee per seller: the store's own fee for the state, or the vendor's own fee when they deliver themselves.
  const sellers = [...new Set(cart.items.map((i) => (i.vendor ? String(i.vendor) : null)))];
  const quotes = await quoteCart(sellers, address.state);
  const cannot = quotes.find((q) => !q.quote);
  if (cannot) {
    throw new HttpError(
      400,
      cannot.vendor ? `${cannot.name} does not deliver to ${address.state}. Remove their items or choose another state` : `We do not deliver to ${address.state} yet`
    );
  }
  const deliveries = quotes.map((q) => ({ vendor: q.vendor, fee: q.quote.fee, estimatedDays: q.quote.estimatedDays, mode: q.quote.mode }));
  const deliveryTotal = deliveries.reduce((sum, d) => sum + d.fee, 0);
  const total = cart.subtotal + deliveryTotal;

  if (cod) {
    const { codEnabled, codMaxAmount } = await getStoreSettings();
    if (!codEnabled) throw new HttpError(400, 'Pay on delivery is not available right now. Please pay online');
    assertVerifiedEmail(req.user, 'order with pay on delivery');
    // Cash is only collected by Square Market. A vendor who delivers their own orders is never handed cash that
    // belongs to the platform, so those orders are paid online (the same rule Konga uses for seller-delivered orders).
    if (deliveries.some((d) => d.mode === 'vendor')) {
      throw new HttpError(400, 'Pay on delivery is not available for items a vendor delivers themselves. Please pay online');
    }
    if (total > codMaxAmount) {
      throw new HttpError(400, `Pay on delivery is available for orders up to ₦${codMaxAmount.toLocaleString('en-NG')}. Please pay online for this order`);
    }
    if ((await Order.countDocuments({ user: req.user._id, paymentStatus: 'cod', cancelledAt: null })) >= MAX_OPEN_COD_ORDERS) {
      throw new HttpError(409, 'You have pay-on-delivery orders still waiting to be delivered. Please wait for them, or pay online for this one');
    }
    await assertCodMessageLimit({ user: req.user, phone: address.phone, email: req.body.email });
  }

  const details = {
    user: req.user._id,
    orderNumber: orderNumber(),
    items: cart.items.map((i) => ({
      product: i.product.id,
      vendor: i.vendor,
      title: i.product.title,
      image: i.product.image,
      price: i.price,
      quantity: i.quantity,
      options: i.options,
      ageRestricted: Boolean(i.product.ageRestricted),
    })),
    ageConfirmed: adultOnly ? true : undefined,
    address,
    contactEmail: req.body.email,
    subtotal: cart.subtotal,
    deliveries,
    deliveryTotal,
    total,
    currency,
    paymentMethod: cod ? 'cod' : 'online',
    paymentStatus: cod ? 'cod' : 'pending',
    // {PREFIX}-{uuid}: the router sends the webhook back here because of the prefix. A pay-on-delivery order
    // has no payment to wait for, so its reference never matches a KoraPay event.
    checkoutReference: cod ? `COD-${crypto.randomUUID()}` : `${prefix}-${crypto.randomUUID()}`,
    stockHeld: true,
  };

  // The stock is set aside and the order saved together. A pay-on-delivery order is also placed in the same step.
  const order = await atomically(async () => {
    await reserveStock(details.items);
    const created = await Order.create(details);
    if (cod) await placeCodOrder(created);
    return created;
  });
  if (cod) return res.status(201).json({ orderNumber: order.orderNumber, paymentMethod: 'cod' });

  let charge;
  try {
    charge = await korapay.initializeCharge({
      amount: total,
      currency,
      reference: order.checkoutReference,
      customer: { name: address.fullName, email: req.body.email ?? req.user.email },
      redirectUrl: `${webUrl}/orders/${order.orderNumber}`,
    });
  } catch (err) {
    await markPaymentFailed(order);
    throw err;
  }

  res.status(201).json({ orderNumber: order.orderNumber, checkoutUrl: charge.checkout_url });
});

// Where an order has got to, in a word or two, for the list.
function progressLabel(order, shipments) {
  if (order.paymentStatus === 'cancelled') return 'Cancelled';
  if (shipments.length === 0) return undefined;
  const p = orderProgress(shipments);
  if (p.cancelled) return 'Cancelled';
  if (p.partial && p.stage !== 'shipped' && p.stage !== 'delivered') return 'Partly shipped';
  return p.stage === 'placed' ? 'Order placed' : LABEL[p.stage];
}

// What delivery would cost for the signed-in customer's cart, seller by seller, for a state.
// The checkout page shows it before they pay, so nobody is surprised.
router.get('/delivery-quote', async (req, res) => {
  const state = String(req.query.state ?? '');
  if (!states.includes(state)) throw new HttpError(400, 'state: Choose your state');
  const cart = await readCart(req.user._id);
  const sellers = [...new Set(cart.items.map((i) => (i.vendor ? String(i.vendor) : null)))];
  const quotes = await quoteCart(sellers, state);
  res.json({
    sellers: quotes.map((q) => ({
      vendor: q.vendor,
      name: q.name,
      available: Boolean(q.quote),
      mode: q.quote?.mode,
      fee: q.quote?.fee,
      estimatedDays: q.quote?.estimatedDays,
    })),
    // Pay on delivery needs every seller to be delivered by Square Market.
    codAllowed: quotes.every((q) => q.quote && q.quote.mode === 'platform'),
  });
});

router.get('/', async (req, res) => {
  // A cancelled order the customer removed from their list stays hidden.
  const orders = await Order.find({ user: req.user._id, paymentStatus: { $ne: 'failed' }, hiddenByCustomer: { $ne: true } }).sort({ createdAt: -1 });
  const shipments = await Shipment.find({ order: { $in: orders.map((o) => o._id) } }).select('order status timeline');
  res.json({
    orders: orders.map((o) => ({
      ...o.toObject(),
      checkoutReference: undefined,
      deliveries: undefined,
      needsAttention: undefined,
      progress: progressLabel(o, shipments.filter((s) => String(s.order) === String(o._id))),
    })),
  });
});

const findMine = async (req) => {
  const order = await Order.findOne({ orderNumber: req.params.orderNumber });
  if (!order || (String(order.user) !== String(req.user._id) && req.user.role !== 'admin')) {
    throw new HttpError(404, 'Order not found');
  }
  return order;
};

router.get('/:orderNumber', async (req, res) => {
  res.json({ order: await view(await findMine(req)) });
});

// "I received my order": the customer confirms it arrived. This is how an order is completed when the person who
// delivered it has no code, and it proves delivery just as well.
router.post('/:orderNumber/shipments/:id/confirm-delivery', async (req, res) => {
  const order = await findMine(req);
  const shipment = await Shipment.findOne({ _id: req.params.id, order: order._id });
  if (!shipment) throw new HttpError(404, 'Shipment not found');
  if (String(order.user) !== String(req.user._id)) throw new HttpError(403, 'Only the customer can confirm delivery');
  if (shipment.status !== 'shipped') throw new HttpError(409, 'You can confirm it once the order is on its way');
  if (shipment.dispute?.status === 'open') throw new HttpError(409, 'You reported a problem with this order. Square Market is looking into it');
  await moveShipment(shipment, 'delivered', ['delivered'], { by: 'customer' });
  res.json({ order: await view(await Order.findById(order._id)) });
});

// "Report a problem": the vendor's money for this shipment is held until Square Market decides.
router.post('/:orderNumber/shipments/:id/report', validate(z.object({ reason: z.string().trim() })), async (req, res) => {
  const order = await findMine(req);
  const shipment = await Shipment.findOne({ _id: req.params.id, order: order._id });
  if (!shipment) throw new HttpError(404, 'Shipment not found');
  if (String(order.user) !== String(req.user._id)) throw new HttpError(403, 'Only the customer can report a problem');
  await openDispute(shipment, req.body.reason);
  res.json({ order: await view(await Order.findById(order._id)) });
});

const returnSchema = z.object({
  items: z.array(z.object({ line: z.number().int().min(0), quantity: z.number().int().min(1) })).min(1, 'Choose what you are returning').max(50),
  reason: z.enum(['faulty', 'wrong_item', 'not_as_described', 'changed_mind'], { message: 'Choose why you are returning it' }),
  details: z.string().trim().max(500, 'Keep it under 500 characters').optional(),
});

router.post('/:orderNumber/shipments/:id/returns', validate(returnSchema), async (req, res) => {
  const order = await findMine(req);
  if (String(order.user) !== String(req.user._id)) throw new HttpError(403, 'Only the customer can ask for a return');
  await returns.requestReturn(order, req.params.id, req.body);
  res.status(201).json({ order: await view(await Order.findById(order._id)) });
});

router.post('/:orderNumber/returns/:returnId/cancel', async (req, res) => {
  const order = await findMine(req);
  if (String(order.user) !== String(req.user._id)) throw new HttpError(403, 'Only the customer can cancel their return');
  const mine = await ReturnRequest.exists({ _id: req.params.returnId, order: order._id });
  if (!mine) throw new HttpError(404, 'Return not found');
  await returns.cancelReturn(req.params.returnId);
  res.json({ order: await view(await Order.findById(order._id)) });
});

// Cancel the whole order. Allowed only while nothing is packed or on its way (see whyNotCancellable). If the customer
// already paid online, a refund is recorded for Square Market to send.
router.post(
  '/:orderNumber/cancel',
  validate(z.object({ reason: z.string().trim().min(2, 'Tell us why you are cancelling').max(100), note: z.string().trim().max(300).optional() })),
  async (req, res) => {
    const order = await findMine(req);
    if (String(order.user) !== String(req.user._id)) throw new HttpError(403, 'Only the customer can cancel their order');
    const why = await whyNotCancellable(order);
    if (why) throw new HttpError(409, why);
    await cancelOrder(order, { by: 'customer', reason: req.body.reason, note: req.body.note });
    res.json({ order: await view(await Order.findById(order._id)) });
  }
);

// Take a cancelled order off the customer's list. Square Market keeps the record (it may still owe a refund).
router.delete('/:orderNumber', async (req, res) => {
  const order = await findMine(req);
  if (String(order.user) !== String(req.user._id)) throw new HttpError(403, 'Only the customer can remove their order');
  const shipments = await Shipment.find({ order: order._id }).select('status');
  const cancelled = order.paymentStatus === 'cancelled' || (Boolean(order.cancelledAt) && shipments.every((x) => x.status === 'cancelled'));
  if (!cancelled && order.paymentStatus !== 'failed') throw new HttpError(409, 'Only a cancelled order can be deleted. Cancel it first, if it can still be cancelled');
  await Order.updateOne({ _id: order._id }, { hiddenByCustomer: true });
  res.json({ ok: true });
});

// The customer's return page calls this so the order updates even if the webhook is a few seconds late.
router.post('/:orderNumber/verify', async (req, res) => {
  const order = await findMine(req);
  if (order.paymentStatus === 'pending') await checkPayment(order);
  res.json({ order: await view(await Order.findById(order._id)) });
});

module.exports = router;
