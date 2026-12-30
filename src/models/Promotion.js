const mongoose = require('mongoose');

// A product shown as "Sponsored" for a number of days. A vendor pays from their wallet; the admin can also
// start one, for example after a vendor paid by bank transfer, or for one of the store's own products.
const promotionSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    // null for Square Market's own products.
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', default: null, index: true },
    // 'sponsored' shows the product in the store's Sponsored places. 'banner' is a slot on the homepage banner.
    placement: { type: String, enum: ['sponsored', 'banner'], default: 'sponsored', index: true },
    days: { type: Number, required: true, min: 1 },
    // Empty while a paid banner waits for its design.
    startsAt: { type: Date },
    endsAt: { type: Date, index: true },
    // Naira paid for it, and how much of that was later given back.
    price: { type: Number, required: true, min: 0 },
    refunded: { type: Number, default: 0, min: 0 },
    source: { type: String, enum: ['wallet', 'card', 'admin'], required: true },
    note: { type: String, trim: true, maxlength: 200 },
    cancelledAt: { type: Date },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Promotion', promotionSchema);
