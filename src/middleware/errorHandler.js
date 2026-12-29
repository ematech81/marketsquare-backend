const HttpError = require('../utils/httpError');

function notFound(req, res) {
  res.status(404).json({ message: `Route not found: ${req.method} ${req.originalUrl}` });
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  // Our own errors are written for the person reading them. Anything else may describe the database or the code,
  // so it is logged here and the reply says nothing about it.
  if (err instanceof HttpError) {
    if (err.status >= 500) console.error(err);
    return res.status(err.status).json({ message: err.message });
  }
  if (err.name === 'CastError') return res.status(404).json({ message: 'Not found' });
  if (err.code === 11000) return res.status(409).json({ message: 'That already exists' });
  if (err.name === 'ValidationError') return res.status(400).json({ message: 'Some of what you entered is not valid' });
  // Errors from reading the request (bad JSON, too large) carry their own 4xx status.
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ message: status >= 500 ? 'Something went wrong' : 'The request could not be read' });
}

module.exports = { notFound, errorHandler };
