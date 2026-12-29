const PAGE_SIZE = 50;

// ?page=2 and so on. Anything odd means the first page.
const pageOf = (req) => Math.max(1, parseInt(req.query.page, 10) || 1);
const pagesFor = (total) => Math.max(1, Math.ceil(total / PAGE_SIZE));

module.exports = { PAGE_SIZE, pageOf, pagesFor };
