const Order = require('../models/Order');
const Product = require('../models/Product');
const HttpError = require('../utils/httpError');
const { atomically } = require('../utils/atomic');

// Takes the items off the shelf when the order is made, so two people cannot buy the last one. Call inside
// atomically(): if any item is short, everything taken for this order is put back.
async function reserveStock(lines) {
  for (const line of lines) {
    const res = await Product.updateOne({ _id: line.product, stock: { $gte: line.quantity } }, { $inc: { stock: -line.quantity } });
    if (res.modifiedCount === 0) throw new HttpError(409, `${line.title}: not enough left in stock. Update your cart to continue`);
  }
}

// Puts an unpaid order's items back on sale. Safe to call any number of times.
async function releaseHold(orderId) {
  return atomically(async () => {
    const held = await Order.findOneAndUpdate({ _id: orderId, stockHeld: true, paymentStatus: { $ne: 'paid' } }, { $set: { stockHeld: false } });
    if (!held) return false;
    for (const line of held.items) await Product.updateOne({ _id: line.product }, { $inc: { stock: line.quantity } });
    return true;
  });
}

// What this customer's own unpaid orders are holding, by product. Their cart must not show those items as sold out
// just because they are holding them.
async function heldByUser(userId) {
  const orders = await Order.find({ user: userId, stockHeld: true, paymentStatus: 'pending' }).select('items.product items.quantity');
  const held = new Map();
  for (const line of orders.flatMap((o) => o.items)) held.set(String(line.product), (held.get(String(line.product)) ?? 0) + line.quantity);
  return held;
}

// A customer who checks out again has given up on their earlier unpaid attempt.
async function releaseHoldsOfUser(userId) {
  const orders = await Order.find({ user: userId, stockHeld: true, paymentStatus: 'pending' }).select('_id');
  for (const order of orders) await releaseHold(order._id);
}

module.exports = { reserveStock, releaseHold, releaseHoldsOfUser, heldByUser };
