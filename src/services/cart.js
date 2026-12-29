const Cart = require('../models/Cart');
const { heldByUser } = require('./stock');

const sameOptions = (a, b) =>
  a.length === b.length && a.every((x) => b.some((y) => y.name === x.name && y.value === x.value));

const stockIssue = (available, wanted) => (available >= wanted ? null : available === 0 ? 'Out of stock' : `Only ${available} left`);

// Reads the cart with live prices and stock. Items whose product was removed or unpublished are dropped
// from the view, and items asking for more than is in stock are flagged so checkout can refuse them.
async function readCart(userId) {
  const cart = await Cart.findOne({ user: userId }).populate({
    path: 'items.product',
    populate: { path: 'vendor', select: 'businessName status' },
  });

  const held = await heldByUser(userId);
  // The same product in two sizes shares one stock count.
  const wanted = new Map();
  for (const item of cart?.items ?? []) {
    if (item.product) wanted.set(String(item.product._id), (wanted.get(String(item.product._id)) ?? 0) + item.quantity);
  }

  const lines = [];
  for (const item of cart?.items ?? []) {
    const p = item.product;
    if (!p || p.status !== 'active') continue;
    if (p.vendor && p.vendor.status !== 'approved') continue;
    lines.push({
      id: item._id,
      product: {
        id: p._id,
        title: p.title,
        slug: p.slug,
        image: p.images[0]?.url ?? null,
        seller: p.vendor ? { id: p.vendor._id, name: p.vendor.businessName } : { id: null, name: 'Square Market' },
        ageRestricted: Boolean(p.ageRestricted),
      },
      vendor: p.vendor ? p.vendor._id : null,
      price: p.price,
      quantity: item.quantity,
      options: item.options,
      stock: p.stock + (held.get(String(p._id)) ?? 0),
      issue: stockIssue(p.stock + (held.get(String(p._id)) ?? 0), wanted.get(String(p._id))),
      lineTotal: p.price * item.quantity,
    });
  }

  const subtotal = lines.reduce((sum, l) => sum + l.lineTotal, 0);
  const itemCount = lines.reduce((sum, l) => sum + l.quantity, 0);
  return { items: lines, subtotal, itemCount };
}

module.exports = { readCart, sameOptions };
