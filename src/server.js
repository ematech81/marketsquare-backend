const mongoose = require('mongoose');
const app = require('./app');
const connectDb = require('./config/db');
const { port, nodeEnv } = require('./config/env');
const { reportError } = require('./services/monitor');
const { releaseDueEarnings } = require('./services/wallet');
const { recheckPendingPayments } = require('./services/payments');
const { recheckPromotionPayments } = require('./services/promotions');
const mailer = require('./services/mailer');

const server = app.listen(port, () => console.log(`API running on http://localhost:${port}`));

// Runs a job every so often, only while the database is connected, and never twice at once.
const jobs = new Set();
function every(minutes, name, work) {
  let busy = false;
  return setInterval(() => {
    if (busy || mongoose.connection.readyState !== 1) return;
    busy = true;
    const job = work()
      .catch((err) => reportError(err, name))
      .finally(() => {
        busy = false;
        jobs.delete(job);
      });
    jobs.add(job);
  }, minutes * 60 * 1000);
}

const timers = [
  // Vendor earnings whose protection period is over become available for payout.
  every(10, 'Releasing vendor earnings', () => releaseDueEarnings()),
  // Asks KoraPay about payments still waiting, and puts abandoned checkouts' stock back on sale.
  every(5, 'Rechecking payments', () => recheckPendingPayments()),
  every(5, 'Rechecking promotion payments', () => recheckPromotionPayments()),
];

// On a restart or deploy: stop taking new requests, let the current ones and any background work finish, then exit.
let closing = false;
async function shutDown(signal, exitCode = 0) {
  if (closing) return;
  closing = true;
  console.log(`${signal}: shutting down`);
  timers.forEach(clearInterval);
  // Never hang a deploy: give up waiting after 20 seconds.
  setTimeout(() => process.exit(1), 20000).unref();
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeIdleConnections();
  });
  await Promise.allSettled([...jobs, mailer.idle()]);
  await mongoose.disconnect();
  process.exit(exitCode);
}
process.on('SIGTERM', () => shutDown('SIGTERM'));
process.on('SIGINT', () => shutDown('SIGINT'));

process.on('unhandledRejection', (err) => reportError(err, 'Unhandled promise rejection'));
// After this the process is in an unknown state, so it restarts.
process.on('uncaughtException', (err) => {
  reportError(err, 'Uncaught exception');
  shutDown('Uncaught exception', 1);
});

// A first connection that fails is not retried by the database library, so it is done here. Otherwise a server started
// while the network or Atlas was unavailable would stay broken until someone restarted it.
function connect() {
  connectDb().catch(async (err) => {
    console.error('MongoDB connection failed. Check MONGODB_URI in api/.env, and that Atlas allows your address.');
    await reportError(err, 'Connecting to the database');
    // In production the host restarts it and tries again.
    if (nodeEnv === 'production') return shutDown('Database unavailable', 1);
    console.log('Trying the database again in 10 seconds');
    setTimeout(connect, 10000);
  });
}
connect();
