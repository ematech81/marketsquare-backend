const mongoose = require('mongoose');
const { mongoUri } = require('./env');

async function connectDb() {
  await mongoose.connect(mongoUri);
  console.log('MongoDB connected');
  const { setName, msg } = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!setName && msg !== 'isdbgrid') {
    console.error('This MongoDB is not a replica set, so orders and payments will fail. Use MongoDB Atlas, or start mongod with a replica set.');
  }
}

module.exports = connectDb;
