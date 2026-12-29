const { AsyncLocalStorage } = require('async_hooks');
const mongoose = require('mongoose');

// Every database call made inside a transaction joins it without having to be told.
mongoose.set('transactionAsyncLocalStorage', true);

// Messages waiting for the current transaction to be saved.
const waiting = new AsyncLocalStorage();

const run = (fn) => {
  Promise.resolve()
    .then(fn)
    .catch((err) => console.error('After-save task failed:', err.message));
};

// Runs `work` as one all-or-nothing change: if anything in it fails (or the server stops), none of it is saved.
// The database may run `work` again when two requests collide, so it must only change the database. Anything that
// cannot be undone (emails, SMS, notifications) goes through afterCommit.
// Needs a MongoDB replica set, which every Atlas cluster is. Calling it inside another atomically() joins that one.
async function atomically(work) {
  if (waiting.getStore()) return work();

  let queued = [];
  let result;
  await mongoose.connection.transaction(async () => {
    queued = []; // a second attempt starts again
    result = await waiting.run(queued, work);
  });
  queued.forEach(run);
  return result;
}

// Does `fn` once the change is really saved, or straight away when there is no transaction.
function afterCommit(fn) {
  const queue = waiting.getStore();
  if (queue) queue.push(fn);
  else run(fn);
}

module.exports = { atomically, afterCommit };
