const mongoose = require('mongoose');

// A vendor paying for a promotion through KoraPay. The promotion starts only once KoraPay confirms the money.
const chargeSchema = new mongoose.Schema(
  {
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    days: { type: Number, required: true, min: 1 },
    placement: { type: String, enum: ['sponsored', 'banner'], default: 'sponsored' },
    // Fixed when payment starts, so a later price change does not affect it.
    price: { type: Number, required: true, min: 1 },
    reference: { type: String, required: true, unique: true },
    status: { type: String, enum: ['pending', 'paid', 'failed', 'review'], default: 'pending', index: true },
    // Once paid: did the promotion start, or did the money go to the wallet because it no longer could?
    outcome: { type: String, enum: ['started', 'wallet'] },
    paidAt: { type: Date },
  },
  { timestamps: true }
);

module.exports = mongoose.model('PromotionCharge', chargeSchema);
