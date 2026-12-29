const app = require('./app');
const connectDb = require('./config/db');
const { port } = require('./config/env');

app.listen(port, () => console.log(`API running on http://localhost:${port}`));

// Every 10 minutes: vendor earnings whose protection period is over become available for payout.
const { releaseDueEarnings } = require('./services/wallet');
setInterval(() => {
  releaseDueEarnings().catch((err) => console.error('Releasing earnings failed:', err.message));
}, 10 * 60 * 1000).unref();

// Every 5 minutes: ask KoraPay about payments still waiting, and put abandoned checkouts' stock back on sale.
const mongoose = require('mongoose');
const { recheckPendingPayments } = require('./services/payments');
setInterval(() => {
  if (mongoose.connection.readyState !== 1) return;
  recheckPendingPayments().catch((err) => console.error('Rechecking payments failed:', err.message));
}, 5 * 60 * 1000).unref();

connectDb().catch((err) => {
  console.error('MongoDB connection failed:', err.message);
  console.error('Check MONGODB_URI in api/.env');
});
