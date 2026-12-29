const Order = require('../models/Order');
const korapay = require('./korapay');
const { markOrderPaid } = require('./orders');
const { releaseHold } = require('./stock');
const { atomically } = require('../utils/atomic');

// How long stock is kept for someone who has not paid yet, and when an unpaid order is given up on.
// A payment that still arrives afterwards is honoured (see markOrderPaid).
const HOLD_MINUTES = 30;
const GIVE_UP_HOURS = 24;
const DEAD = ['failed', 'cancelled', 'canceled', 'expired'];

async function markPaymentFailed(order) {
  return atomically(async () => {
    const failed = await Order.findOneAndUpdate({ _id: order._id, paymentStatus: 'pending' }, { $set: { paymentStatus: 'failed' } });
    if (failed) await releaseHold(order._id);
  });
}

// Asks KoraPay where a pending order's payment stands, and acts on the answer. Returns KoraPay's status.
async function checkPayment(order) {
  const charge = await korapay.verifyCharge(order.checkoutReference);
  if (charge.status === 'success') await markOrderPaid(order, charge.amount, charge.currency);
  else if (DEAD.includes(charge.status)) await markPaymentFailed(order);
  return charge.status;
}

// Runs every few minutes, so a missed webhook never leaves a paid order waiting, and abandoned checkouts give their
// stock back.
async function recheckPendingPayments(now = new Date()) {
  const before = (minutes) => new Date(now.getTime() - minutes * 60 * 1000);
  const orders = await Order.find({ paymentStatus: 'pending', paymentMethod: 'online', createdAt: { $lte: before(10) } }).sort({ createdAt: 1 });
  for (const order of orders) {
    let status;
    try {
      status = await checkPayment(order);
    } catch (err) {
      // KoraPay is unreachable, or never saw this payment. Try again next time.
      console.error(`Could not check payment for ${order.orderNumber}:`, err.message);
    }
    if (status === 'success' || DEAD.includes(status)) continue;
    if (order.createdAt <= before(GIVE_UP_HOURS * 60)) await markPaymentFailed(order);
    // A payment KoraPay is still processing keeps its stock.
    else if (status !== 'processing' && order.createdAt <= before(HOLD_MINUTES)) await releaseHold(order._id);
  }
}

module.exports = { checkPayment, markPaymentFailed, recheckPendingPayments, HOLD_MINUTES };
