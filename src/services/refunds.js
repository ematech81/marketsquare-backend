const Order = require('../models/Order');
const Shipment = require('../models/Shipment');
const { grossOf } = require('./wallet');
const { notifyAdmins } = require('./notifications');
const { sendMail } = require('./mailer');
const { atomically, afterCommit } = require('../utils/atomic');

const money = (n) => `₦${Number(n).toLocaleString('en-NG')}`;

// Adds one package (its items and delivery fee) to what is owed back to the customer, and returns that amount.
// Nothing is owed when no money was taken: a pay-on-delivery package that never reached the customer.
// Each package can only ever be added once, however many times this is called.
const recordShipmentRefund = (shipment) => atomically(() => addToRefund(shipment));

async function addToRefund(shipment) {
  const order = await Order.findById(shipment.order).select('paymentStatus');
  const taken = order && (order.paymentStatus === 'paid' || (order.paymentStatus === 'cod' && shipment.status === 'delivered'));
  if (!taken) return 0;

  const fresh = await Shipment.findById(shipment._id).select('returnedAmount');
  const claim = await Shipment.updateOne({ _id: shipment._id, refundRecordedAt: { $exists: false } }, { $set: { refundRecordedAt: new Date() } });
  if (claim.modifiedCount === 0) return 0;

  const amount = grossOf(shipment) + (shipment.deliveryFee ?? 0) - (fresh?.returnedAmount ?? 0);
  if (amount <= 0) return 0;
  await addToOrderRefund(order._id, amount);
  return amount;
}

async function addToOrderRefund(orderId, amount) {
  // A refund already waiting grows. After one was sent, a new one starts from zero.
  const grown = await Order.updateOne({ _id: orderId, 'refund.status': 'due' }, { $inc: { 'refund.amount': amount }, $set: { 'refund.dueAt': new Date() } });
  if (grown.matchedCount === 0) {
    await Order.updateOne(
      { _id: orderId },
      { $set: { 'refund.status': 'due', 'refund.amount': amount, 'refund.dueAt': new Date() }, $unset: { 'refund.doneAt': 1, 'refund.note': 1 } }
    );
  }
}

// Tells Square Market there is money to send back.
function announceRefundDue(order, amount, why) {
  notifyAdmins({
    type: 'admin_refund_due',
    title: 'Refund due',
    body: `Order ${order.orderNumber}: ${why}. Refund ${money(amount)} from your KoraPay dashboard, then mark it refunded.`,
    link: `/orders/${order.orderNumber}`,
  });
  const text = `Order ${order.orderNumber}: ${why}. Please refund the customer ${money(amount)} from your KoraPay dashboard, then open the order in the dashboard and mark it as refunded.`;
  afterCommit(() => sendMail({ to: process.env.ADMIN_ALERT_EMAIL, subject: `Refund due: order ${order.orderNumber} (${money(amount)})`, text, html: `<p>${text}</p>` }));
}

module.exports = { recordShipmentRefund, addToOrderRefund, announceRefundDue };
