const express = require('express');
const router = express.Router();
const auditController = require('../controllers/auditController');
const auth = require('../middleware/authMiddleware');
const { requirePermission } = require('../utils/authz');

router.get('/', auth, requirePermission('audit_logs'), auditController.getAuditLogs);

module.exports = router;
