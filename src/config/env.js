require('dotenv').config();

const nodeEnv = process.env.NODE_ENV || 'development';

// The login secret signs every sign-in. With a missing or guessable one, anyone could sign themselves in as the admin,
// so the server does not start without a proper one. Automated tests make up their own.
let jwtSecret = process.env.JWT_SECRET;
if (nodeEnv === 'test') jwtSecret ||= 'test-only-secret';
else if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set in api/.env to a long random string (at least 32 characters)');
}

module.exports = {
  // Items in an order must add up to at least this much (Naira). 0 means no minimum.
  minOrderAmount: Number(process.env.MIN_ORDER_AMOUNT) || 0,
  // Customers can return an item within this many days of delivery.
  // 0 switches returns off. Vendors are never paid before this period is over.
  returnDays: /^\d+$/.test(process.env.RETURN_DAYS ?? '') ? Number(process.env.RETURN_DAYS) : 7,
  nodeEnv,
  port: Number(process.env.PORT) || 5000,
  mongoUri: process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/squaremarket',
  jwtSecret,
  clientUrl: process.env.CLIENT_URL || 'http://localhost:3000',
  // Where customers land after paying. Defaults to the first CLIENT_URL entry.
  webUrl: process.env.WEB_URL || (process.env.CLIENT_URL || 'http://localhost:3000').split(',')[0].trim(),
};
