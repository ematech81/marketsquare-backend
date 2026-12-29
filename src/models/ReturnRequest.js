const mongoose = require('mongoose');

// A customer asking to send back items from one delivered package.
//   requested -> approved -> received (the items are back and a refund is recorded)
//             -> rejected
//   requested or approved -> cancelled (by the customer)
const returnSchema = new mongoose.Schema(
  {
    order: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    shipment: { type: mongoose.Schema.Types.ObjectId, ref: 'Shipment', required: true, index: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    vendor: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', default: null },
    items: [
      {
        // Which line of the package, counting from 0.
        line: { type: Number, required: true },
        product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product' },
        title: String,
        price: Number,
        quantity: { type: Number, required: true, min: 1 },
        _id: false,
      },
    ],
    reason: { type: String, enum: ['faulty', 'wrong_item', 'not_as_described', 'changed_mind'], required: true },
    details: String,
    status: { type: String, enum: ['requested', 'approved', 'rejected', 'received', 'cancelled'], default: 'requested', index: true },
    decisionNote: String,
    decidedAt: Date,
    receivedAt: Date,
    restocked: Boolean,
    // What the customer is owed for it, set when the items are received.
    refundAmount: Number,
  },
  { timestamps: true }
);

module.exports = mongoose.model('ReturnRequest', returnSchema);
