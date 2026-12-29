// Encrypts ID and account numbers saved before encryption was added. Safe to run more than once.
// Run it where DATA_ENCRYPTION_KEY / JWT_SECRET are the same as your live server's:  npm run encrypt:data
const mongoose = require('mongoose');
const connectDb = require('../config/db');
const Vendor = require('../models/Vendor');
const PayoutRequest = require('../models/PayoutRequest');
const { protect } = require('../utils/secretBox');

// Works on the raw documents, so nothing else about them changes.
async function encryptField(Model, field) {
  const plain = await Model.collection.find({ [field]: { $type: 'string', $not: /^enc1:/ } }, { projection: { [field]: 1 } }).toArray();
  let count = 0;
  for (const doc of plain) {
    const value = field.split('.').reduce((v, k) => v?.[k], doc);
    if (!value) continue;
    // Only if it has not changed since it was read.
    count += (await Model.collection.updateOne({ _id: doc._id, [field]: value }, { $set: { [field]: protect(value) } })).modifiedCount;
  }
  return count;
}

const encryptStoredData = async () => ({
  idNumbers: await encryptField(Vendor, 'idNumber'),
  vendorAccounts: await encryptField(Vendor, 'bank.accountNumber'),
  payoutAccounts: await encryptField(PayoutRequest, 'bank.accountNumber'),
});

if (require.main === module) {
  connectDb()
    .then(encryptStoredData)
    .then((done) => console.log('Encrypted:', done))
    .then(() => mongoose.disconnect())
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { encryptStoredData };
