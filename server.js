// FigBridge Server — v1.0
// Deployed on Render.com free tier
// Single endpoint: POST /capture { url } → returns H2F JSON

'use strict';

const express    = require('express');
const cors       = require('cors');
const { capture } = require('./capturer');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── Middleware ────────────────────────────────────────────────
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '1mb' }));

// ── Simple in-memory queue (one capture at a time on free tier) ──
let isBusy = false;
const queue = [];

function processQueue() {
  if (isBusy || queue.length === 0) return;
  isBusy = true;
  const { url, res } = queue.shift();

  console.log('[FigBridge] Capturing:', url);

  capture(url)
    .then(function(h2f) {
      res.json({ success: true, data: h2f });
    })
    .catch(function(err) {
      console.error('[FigBridge] Capture failed:', err.message);
      res.status(500).json({ success: false, error: err.message });
    })
    .finally(function() {
      isBusy = false;
      processQueue();
    });
}

// ── Health check (keeps Render free tier alive via UptimeRobot) ──
app.get('/health', function(req, res) {
  res.json({
    status:  'ok',
    busy:    isBusy,
    queued:  queue.length,
    version: '1.0.0'
  });
});

// ── Main capture endpoint ─────────────────────────────────────
app.post('/capture', function(req, res) {
  var url = (req.body && req.body.url) ? req.body.url.trim() : '';

  if (!url) {
    return res.status(400).json({ success: false, error: 'url is required' });
  }

  // Ensure URL has a protocol
  if (url.indexOf('http') !== 0) {
    url = 'https://' + url;
  }

  // Validate it's a real URL
  try {
    new URL(url);
  } catch (e) {
    return res.status(400).json({ success: false, error: 'Invalid URL' });
  }

  // Queue limit — prevent abuse on free tier
  if (queue.length >= 3) {
    return res.status(429).json({ success: false, error: 'Server busy. Try again in a moment.' });
  }

  // Set a long timeout for the response (captures can take 60-120s)
  res.setTimeout(180000);

  queue.push({ url: url, res: res });
  processQueue();
});

// ── Start server ──────────────────────────────────────────────
app.listen(PORT, function() {
  console.log('[FigBridge] Server running on port ' + PORT);
});
