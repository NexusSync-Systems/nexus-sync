const express = require('express');
const router = express.Router();
const referralController = require('../controllers/referralController');
const auth = require('../middleware/authMiddleware');
const { requirePermission } = require('../utils/authz');

const requireReferralsPermission = requirePermission('referrals');

router.get('/stats', auth, requireReferralsPermission, referralController.getStats);
router.get('/admin/all', auth, requireReferralsPermission, referralController.getAllReferrals);
router.post('/generate-code', auth, requireReferralsPermission, referralController.generateCode);
router.post('/:id/confirm', auth, requireReferralsPermission, referralController.confirmReferral);

module.exports = router;
