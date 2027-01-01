const express = require('express');
const router = express.Router();
const chatController = require('../controllers/chatController');
const authMiddleware = require('../middleware/authMiddleware');
const { normalizedRoleName, requirePermission } = require('../utils/authz');
const { parsePermissions } = require('../constants/permissions');

// API access keeps Agency Admin allowed even though the UI hides operational tabs,
// unless an explicit DB override sets messaging: false.
const requireMessagingAccess = requirePermission('messaging', {
  allowWhen: (req) => {
    if (normalizedRoleName(req.user?.role) !== 'agency_admin') return false;
    return parsePermissions(req.user?.role?.permissions).messaging !== false;
  }
});

router.use(authMiddleware);
router.use(requireMessagingAccess);
router.get('/', chatController.getChats);
router.get('/profile/:profileId', chatController.getProfileChats);
router.get('/:chatId/messages', require('../controllers/messageController').getMessages);
router.post('/:chatId/sync', chatController.syncChatHistory);

module.exports = router;
