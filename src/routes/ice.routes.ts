import { Router, Response } from 'express';
import { requireAuth, AuthenticatedRequest } from '../middleware/auth.middleware';
import { config } from '../config';

/**
 * GET /api/ice-servers -> STUN/TURN servers for calls (signed-in users only).
 * Served from here so a relay can be added or rotated without rebuilding the apps.
 */
const router = Router();

router.get('/', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
  const iceServers: Array<{ urls: string[]; username?: string; credential?: string }> = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ];
  if (config.turn.urls.length > 0) {
    iceServers.push({ urls: config.turn.urls, username: config.turn.username, credential: config.turn.credential });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: { iceServers, relay: config.turn.urls.length > 0 } });
});

export default router;
