const jwt = require('jsonwebtoken');
const { jwtSecret } = require('../config/env');

const signToken = (user) => jwt.sign({ sub: user._id.toString(), v: user.sessionVersion ?? 0 }, jwtSecret, { expiresIn: '7d' });

module.exports = { signToken };
