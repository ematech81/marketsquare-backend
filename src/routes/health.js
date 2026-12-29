const router = require('express').Router();
const mongoose = require('mongoose');

const TIMEOUT_MS = 3000;

async function databaseAnswers() {
  if (mongoose.connection.readyState !== 1) return false;
  let timer;
  try {
    await Promise.race([
      mongoose.connection.db.admin().command({ ping: 1 }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// For the host and uptime monitors: 200 only when the API can actually serve orders, 503 otherwise.
router.get('/', async (req, res) => {
  const database = await databaseAnswers();
  res.status(database ? 200 : 503).json({ status: database ? 'ok' : 'unavailable', database, service: 'square-market-api', time: new Date().toISOString() });
});

module.exports = router;
