const Order = require('../models/Order');
const HttpError = require('../utils/httpError');

// A pay-on-delivery order sends an SMS and an email without any money changing hands, to whatever phone number and
// email were typed. These daily limits stop it being used to pester people or to run up the SMS bill, including by
// placing an order, cancelling it and placing another.
const PER_DAY = 5;

async function assertCodMessageLimit({ user, phone, email }) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const today = { paymentMethod: 'cod', createdAt: { $gte: since } };
  // 0803..., +234803... and 234803... are the same phone.
  const samePhone = new RegExp(`${phone.slice(-10)}$`);

  const counts = await Promise.all([
    Order.countDocuments({ ...today, user: user._id }),
    Order.countDocuments({ ...today, 'address.phone': samePhone }),
    email && email !== user.email ? Order.countDocuments({ ...today, contactEmail: email }) : 0,
  ]);
  if (counts.some((n) => n >= PER_DAY)) {
    throw new HttpError(429, 'You have placed several pay-on-delivery orders today. Please pay online for this one, or try again tomorrow');
  }
}

module.exports = { assertCodMessageLimit, PER_DAY };
