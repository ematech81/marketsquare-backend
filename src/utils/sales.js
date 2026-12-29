// For adding up what customers have really spent: what was collected, less what has been or must be sent back.
const amountWhen = (status) => ({ $cond: [{ $eq: ['$refund.status', status] }, '$refund.amount', 0] });

const KEPT = {
  $subtract: [
    { $ifNull: ['$paidAmount', '$total'] },
    // refund.refunded is everything sent so far; refunds marked done before it existed only have the amount.
    { $add: [{ $ifNull: ['$refund.refunded', amountWhen('done')] }, amountWhen('due')] },
  ],
};

module.exports = { KEPT };
