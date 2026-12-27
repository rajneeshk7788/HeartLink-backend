import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import express, { Router } from 'express';

/**
 * Serves the admin web dashboard at /admin. The files are built from the `admin` project
 * (`npm run build` there copies them here). They hold no data: the page signs in and uses the
 * Admin* GraphQL operations, which check for an admin account on every request.
 */
const ADMIN_DIR = path.join(__dirname, '..', '..', 'public', 'admin');

/** Hashes of the inline scripts Next.js writes into the pages, so that no other inline script can run. */
const inlineScriptHashes = (): string[] => {
  const hashes = new Set<string>();
  const pages = fs.readdirSync(ADMIN_DIR, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.html'));
  for (const page of pages) {
    const html = fs.readFileSync(path.join(ADMIN_DIR, page), 'utf8');
    for (const [, code] of html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
      hashes.add(`'sha256-${crypto.createHash('sha256').update(code).digest('base64')}'`);
    }
  }
  return [...hashes];
};

const router = Router();

if (fs.existsSync(path.join(ADMIN_DIR, 'index.html'))) {
  const contentSecurityPolicy = [
    "default-src 'none'",
    `script-src 'self' ${inlineScriptHashes().join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    // Chat photos are shown from memory (blob:); the default profile pictures come from DiceBear
    "img-src 'self' data: blob: https://api.dicebear.com",
    "font-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');

  router.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', contentSecurityPolicy);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  });
  // File names in here change with their content, so browsers may keep them
  router.use('/_next/static', express.static(path.join(ADMIN_DIR, '_next', 'static'), { immutable: true, maxAge: '1y' }));
  router.use(express.static(ADMIN_DIR));
  router.use((_req, res) => {
    res.status(404).sendFile(path.join(ADMIN_DIR, '404.html'));
  });
}

export default router;
