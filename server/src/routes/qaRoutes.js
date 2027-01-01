const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/qaController');
const authMiddleware = require('../middleware/authMiddleware');
const { validate } = require('../middleware/validate');
const { createQaRecord, updateQaRecord } = require('../middleware/schemas');
const { requirePermission } = require('../utils/authz');

router.use(authMiddleware);
router.use(requirePermission('qa_hub'));

// Kontrola komunikace — hodnocení konkrétní zprávy. Jen pro vedoucí role,
// omezení je v controlleru (isManagerRole).
router.post('/reviews', (req, res) => ctrl.createReview(req, res));
router.get('/reviews', (req, res) => ctrl.getReviews(req, res));

router.post('/records', validate(createQaRecord), (req, res) => ctrl.createRecord(req, res));
router.get('/records', (req, res) => ctrl.getRecords(req, res));
router.get('/stats', (req, res) => ctrl.getStats(req, res));
router.get('/leaderboard', (req, res) => ctrl.getLeaderboard(req, res));
router.put('/records/:id', validate(updateQaRecord), (req, res) => ctrl.updateRecord(req, res));
router.delete('/records/:id', (req, res) => ctrl.deleteRecord(req, res));

module.exports = router;
