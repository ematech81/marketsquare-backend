// For someone who lost both their phone and their backup codes. Run on the server:
//   npm run reset:2fa -- you@example.com
const mongoose = require('mongoose');
const connectDb = require('../config/db');
const User = require('../models/User');
const { TURN_OFF } = require('../services/twoFactor');

async function run() {
  const email = (process.argv[2] || '').toLowerCase();
  if (!email) {
    console.error('Give the email address: npm run reset:2fa -- you@example.com');
    process.exit(1);
  }
  await connectDb();
  const user = await User.findOneAndUpdate({ email }, { ...TURN_OFF, $inc: { sessionVersion: 1 } });
  console.log(user ? `Two-step sign-in is off for ${email}` : `No account for ${email}`);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
