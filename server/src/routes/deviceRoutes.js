const express = require('express');
const router = express.Router();
const deviceController = require('../controllers/deviceController');
const authMiddleware = require('../middleware/authMiddleware');
const { deviceUnauthLimiter, signalingLimiter } = require('../middleware/rateLimiters');
const { validate } = require('../middleware/validate');
const { registerPushToken, verifyDeviceBinding, revokeDeviceBinding, relayMessage, mobileMessage, mobileCall } = require('../middleware/schemas');

// GoIP uses urlencoded for its POST
router.post('/goip/sms', deviceUnauthLimiter, express.urlencoded({ extended: true }), deviceController.handleGoIP);

// Mobile apps usually use JSON
router.post('/mobile/sms', deviceUnauthLimiter, express.json(), validate(mobileMessage), deviceController.handleMobileSms);
router.post('/mobile/call', deviceUnauthLimiter, express.json(), validate(mobileCall), deviceController.handleMobileCall);
// Relay Mode (Nexus Relay APK)
router.post('/relay', deviceUnauthLimiter, express.json(), validate(relayMessage), deviceController.handleRelay);
router.post('/push-token', authMiddleware, express.json(), validate(registerPushToken), deviceController.registerPushToken);
router.get('/status', authMiddleware, deviceController.getRelayStatus);
router.get('/logs', authMiddleware, deviceController.getLogs);
router.post('/verify', authMiddleware, express.json(), validate(verifyDeviceBinding), deviceController.verifyDeviceBinding);
router.post('/push-test', authMiddleware, express.json(), deviceController.sendTestPush);

// WebRTC Signaling pro Relay telefony (autentikace přes X-Installation-Id a X-Device-Secret)
const relayAuthMiddleware = require('../middleware/relayAuthMiddleware');
const callController = require('../controllers/callController');
router.post('/webrtc/offer', signalingLimiter, express.json(), relayAuthMiddleware, callController.webrtcOffer);
router.post('/webrtc/ice', signalingLimiter, express.json(), relayAuthMiddleware, callController.webrtcIce);
router.post('/webrtc/hangup', signalingLimiter, express.json(), relayAuthMiddleware, callController.webrtcHangup);

// Device Management
router.get('/bindings', authMiddleware, deviceController.getDeviceBindings);
router.post('/revoke-binding', authMiddleware, express.json(), validate(revokeDeviceBinding), deviceController.revokeDeviceBinding);

module.exports = router;
