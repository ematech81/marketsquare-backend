const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const { clientUrl } = require('./config/env');
const { notFound, errorHandler } = require('./middleware/errorHandler');

const app = express();
// Behind Railway or another proxy, so rate limits see the real visitor address.
app.set('trust proxy', 1);

app.use(helmet());
// CLIENT_URL can list several origins (storefront and dashboard), separated by commas.
app.use(cors({ origin: clientUrl.split(',').map((o) => o.trim()), credentials: true }));
// Full request lines on a live server, short ones while developing.
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev', { skip: (req) => req.originalUrl === '/api/health' }));
app.use(express.json());

app.use('/api/health', require('./routes/health'));
app.use('/api/auth', require('./routes/auth'));
app.use('/api/auth', require('./routes/account'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/vendors', require('./routes/vendors'));
// Before every admin route, so each successful change is written to the activity log.
app.use('/api/admin', require('./services/audit').auditAdmin);
app.use('/api/admin', require('./routes/admin'));
app.use('/api/admin', require('./routes/adminActivity'));
app.use('/api/admin', require('./routes/adminCatalog'));
app.use('/api/admin', require('./routes/adminOverview'));
app.use('/api/admin', require('./routes/adminOrders'));
app.use('/api/admin', require('./routes/adminCustomers'));
app.use('/api/admin', require('./routes/adminVendorTools'));
app.use('/api/admin', require('./routes/adminEarnings'));
app.use('/api/admin', require('./routes/adminReturns'));
app.use('/api/admin', require('./routes/banners').adminRouter);
app.use('/api/admin', require('./routes/promotions').adminRouter);
app.use('/api/vendor', require('./routes/promotions').vendorRouter);
app.use('/api/vendor', require('./routes/vendorProducts'));
app.use('/api/vendor', require('./routes/vendorOrders'));
app.use('/api/vendor', require('./routes/vendorWallet'));
app.use('/api/vendor', require('./routes/vendorDelivery'));
app.use('/api', require('./routes/settings'));
app.use('/api', require('./routes/stores'));
app.use('/api', require('./routes/banners').publicRouter);
app.use('/api', require('./routes/reviews'));
app.use('/api', require('./routes/catalog'));
app.use('/api', require('./routes/delivery'));
app.use('/api/cart', require('./routes/cart'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/webhooks', require('./routes/webhooks'));

app.use(notFound);
app.use(errorHandler);

module.exports = app;
