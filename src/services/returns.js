const Order = require('../models/Order');
const Product = require('../models/Product');
const ReturnRequest = require('../models/ReturnRequest');
const Shipment = require('../models/Shipment');
const User = require('../models/User');
const Vendor = require('../models/Vendor');
const WalletTransaction = require('../models/WalletTransaction');
const HttpError = require('../utils/httpError');
const { atomically, afterCommit } = require('../utils/atomic');
const { returnDays } = require('../config/env');
const { addToOrderRefund, announceRefundDue } = require('./refunds');
const { notifyUser, notifyAdmins } = require('./notifications');
const emails = require('./emails');

const REASONS = { faulty: 'Faulty or damaged', wrong_item: 'Wrong item sent', not_as_described: 'Not as described', changed_mind: 'Changed my mind' };
// When it is the seller's fault and the whole package comes back, the delivery fee is refunded too.
const SELLER_FAULT = ['faulty', 'wrong_item', 'not_as_described'];
// Requests in these states have claimed their items.
const COUNTED = ['requested', 'approved', 'received'];
const DAY = 86400000;
const money = (n) => `₦${Number(n).toLocaleString('en-NG')}`;

const deliveredAt = (shipment) => shipment.timeline.find((t) => t.status === 'delivered')?.at;
const returnBy = (shipment) => (deliveredAt(shipment) ? new Date(deliveredAt(shipment).getTime() + returnDays * DAY) : null);

// How many of each line can still be sent back.
function remaining(shipment, requests) {
  const mine = requests.filter((r) => String(r.shipment) === String(shipment._id) && COUNTED.includes(r.status));
  return shipment.items.map((item, line) => item.quantity - mine.flatMap((r) => r.items).filter((i) => i.line === line).reduce((n, i) => n + i.quantity, 0));
}

// null when the customer may ask to return something from this package, otherwise why not.
function whyNotReturnable(order, shipment, requests, now = new Date()) {
  if (returnDays === 0) return 'Returns are not offered.';
  if (shipment.status !== 'delivered') return 'You can return items once they have been delivered.';
  if (!['paid', 'cod'].includes(order.paymentStatus)) return 'This order has no payment to refund.';
  if (!returnBy(shipment) || now > returnBy(shipment)) return `The ${returnDays}-day return period has ended.`;
  if (shipment.dispute?.status === 'open') return 'You have reported a problem with this package. Square Market is looking into it.';
  if (shipment.dispute?.status === 'refunded' || shipment.refundRecordedAt) return 'This package has already been refunded.';
  const own = requests.filter((r) => String(r.shipment) === String(shipment._id));
  if (own.some((r) => ['requested', 'approved'].includes(r.status))) return 'A return for this package is already in progress.';
  if (own.some((r) => r.status === 'rejected')) return 'We have already reviewed a return for this package. Please contact us.';
  if (remaining(shipment, requests).every((n) => n <= 0)) return 'Everything in this package has been returned.';
  return null;
}

async function tellVendor(vendorId, content) {
  if (!vendorId) return;
  const vendor = await Vendor.findById(vendorId).select('user');
  await notifyUser(vendor?.user, content);
}

function tellCustomer(order, request, heading, line) {
  afterCommit(async () => {
    const user = await User.findById(request.user);
    if (!user) return;
    await notifyUser(user._id, { type: `return_${request.status}`, title: heading, body: `Order ${order.orderNumber}. ${line}`.slice(0, 300), link: `/orders/${order.orderNumber}` });
    emails.returnUpdate(order, user, heading, line);
  });
}

const requestReturn = (order, shipmentId, { items, reason, details }) =>
  atomically(async () => {
    const shipment = await Shipment.findOne({ _id: shipmentId, order: order._id });
    if (!shipment) throw new HttpError(404, 'Shipment not found');
    const requests = await ReturnRequest.find({ shipment: shipment._id });
    const why = whyNotReturnable(order, shipment, requests);
    if (why) throw new HttpError(409, why);

    const left = remaining(shipment, requests);
    if (new Set(items.map((i) => i.line)).size !== items.length) throw new HttpError(400, 'items: Choose each item once');
    const lines = items.map(({ line, quantity }) => {
      const item = shipment.items[line];
      if (!item || quantity > left[line]) throw new HttpError(400, 'items: That is more than you can return');
      return { line, quantity, product: item.product, title: item.title, price: item.price };
    });

    // Claiming the package holds the vendor's money, and stops two requests being made at once.
    const claim = await Shipment.updateOne({ _id: shipment._id, returnOpen: { $ne: true }, 'dispute.status': { $ne: 'open' } }, { $set: { returnOpen: true } });
    if (claim.modifiedCount === 0) throw new HttpError(409, 'This package just changed. Please refresh and try again');
    const request = await ReturnRequest.create({ order: order._id, shipment: shipment._id, user: order.user, vendor: shipment.vendor, items: lines, reason, details });

    notifyAdmins({ type: 'admin_return', title: 'Return requested', body: `Order ${order.orderNumber}: ${REASONS[reason]}`, link: '/returns' });
    afterCommit(() => tellVendor(shipment.vendor, { type: 'vendor_return', title: 'A customer asked to return an item', body: `Order ${order.orderNumber}. Your earnings for it are on hold.`, link: '/orders' }));
    return request;
  });

// Ends a request without a refund, and lets the vendor's money be released again.
async function close(requestId, from, changes) {
  const request = await ReturnRequest.findOneAndUpdate({ _id: requestId, status: { $in: from } }, { $set: changes }, { new: true });
  if (!request) throw new HttpError(409, 'This return has already moved on. Please refresh');
  await Shipment.updateOne({ _id: request.shipment }, { $set: { returnOpen: false } });
  return request;
}

const cancelReturn = (requestId) => atomically(() => close(requestId, ['requested', 'approved'], { status: 'cancelled' }));

const decideReturn = (requestId, decision, note) =>
  atomically(async () => {
    let request;
    if (decision === 'reject') {
      request = await close(requestId, ['requested'], { status: 'rejected', decisionNote: note, decidedAt: new Date() });
    } else {
      request = await ReturnRequest.findOneAndUpdate({ _id: requestId, status: 'requested' }, { $set: { status: 'approved', decisionNote: note, decidedAt: new Date() } }, { new: true });
      if (!request) throw new HttpError(409, 'This return has already moved on. Please refresh');
    }
    const order = await Order.findById(request.order);
    if (decision === 'reject') tellCustomer(order, request, 'Your return was not accepted', note);
    else tellCustomer(order, request, 'Your return was approved', note || 'We will contact you to arrange how to send the items back.');
    return request;
  });

// Takes the returned share of the sale back out of what the vendor earned from the package.
async function takeFromVendor(shipment, request, goods, feeRefunded) {
  const { earning } = shipment;
  if (!shipment.vendor || earning?.net === undefined || earning.reversedAt) return 0;
  const commissionBack = earning.gross > 0 ? Math.min(earning.commission, Math.round((earning.commission * goods) / earning.gross)) : 0;
  const feeBack = shipment.fulfilledBy === 'vendor' ? feeRefunded : 0;
  const deduct = goods - commissionBack + feeBack;

  await Shipment.updateOne(
    { _id: shipment._id },
    { $inc: { 'earning.gross': -goods, 'earning.commission': -commissionBack, 'earning.deliveryFee': -feeBack, 'earning.net': -deduct } }
  );
  // Money already released comes out of the available balance, which can go below zero until the next sale covers it.
  await Vendor.updateOne({ _id: shipment.vendor }, { $inc: earning.releasedAt ? { walletBalance: -deduct } : { pendingBalance: -deduct } });
  await WalletTransaction.create({ vendor: shipment.vendor, type: 'return', amount: -deduct, returnRequest: request._id, note: 'Items returned by the customer' });
  return deduct;
}

// The items are back: record the refund, take it from the vendor, and put the stock back if it can be sold again.
const receiveReturn = (requestId, { restock, note }) =>
  atomically(async () => {
    const request = await ReturnRequest.findOneAndUpdate(
      { _id: requestId, status: 'approved' },
      { $set: { status: 'received', receivedAt: new Date(), restocked: restock, ...(note ? { decisionNote: note } : {}) } },
      { new: true }
    );
    if (!request) throw new HttpError(409, 'Only an approved return can be marked as received');
    const shipment = await Shipment.findById(request.shipment);
    if (shipment.refundRecordedAt) throw new HttpError(409, 'This package has already been refunded');
    const order = await Order.findById(request.order);

    const goods = request.items.reduce((sum, i) => sum + i.price * i.quantity, 0);
    const allBack = remaining(shipment, await ReturnRequest.find({ shipment: shipment._id })).every((n) => n <= 0);
    const fee = allBack && SELLER_FAULT.includes(request.reason) ? (shipment.deliveryFee ?? 0) : 0;
    const refund = goods + fee;

    await addToOrderRefund(order._id, refund);
    await takeFromVendor(shipment, request, goods, fee);
    await Shipment.updateOne({ _id: shipment._id }, { $set: { returnOpen: false }, $inc: { returnedAmount: refund } });
    if (restock) {
      for (const item of request.items) await Product.updateOne({ _id: item.product }, { $inc: { stock: item.quantity } });
    }
    request.refundAmount = refund;
    await request.save();

    announceRefundDue(order, refund, 'returned items were received');
    tellCustomer(order, request, 'We received your return', `We will refund ${money(refund)} to you.`);
    afterCommit(() => tellVendor(shipment.vendor, { type: 'vendor_return_received', title: 'Returned items received', body: `Order ${order.orderNumber}. Your earnings for it have been adjusted.`, link: '/wallet' }));
    return request;
  });

module.exports = { REASONS, returnBy, remaining, whyNotReturnable, requestReturn, cancelReturn, decideReturn, receiveReturn };
