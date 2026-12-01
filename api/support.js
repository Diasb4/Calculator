const { getSupportConfig } = require('./_lib/support.js');
const { protectApi } = require('./_lib/security.js');

module.exports = async function handler(req, res) {
    if (!protectApi(req, res, { methods: ['GET'], browser: true })) return;
    return res.status(200).json(getSupportConfig());
};
