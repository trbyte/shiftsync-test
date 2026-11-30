const express = require('express');
const auth = require('./middleware/auth');
const app = express();
app.use('/api', require('./routes/users'), require('./routes/posts'));
app.use('/v2', [require('./routes/tags'), require('./routes/notes')]);
const { router: adminRouter } = require('./routes/admin');
app.use('/admin', auth, adminRouter);
app.use('/api/stats', require('./routes/stats').router);
module.exports = app;
