'use strict';

const express = require('express');
const cors    = require('cors');
const { capture } = require('./capturer');

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '1mb' }));

let isBusy = false;
const queue = [];

function processQueue() {
  if (isBusy || queue.length === 0) return;
  isBusy = true;
  const { url, res } = queue.shift();
  console.log('[FigBridge] Capturing:', url);
  capture(url)
    .then(h2f  => res.json({ success: true, data: h2f }))
    .catch(err => { console.error('[FigBridge] Error:', err.message); res.status(500).json({ success: false, error: err.message }); })
    .finally(() => { isBusy = false; processQueue(); });
}

app.get('/health', (req, res) => res.json({ status: 'ok', busy: isBusy, queued: queue.length, version: '2.0.0' }));

app.post('/capture', function(req, res) {
  var url = (req.body && req.body.url) ? req.body.url.trim() : '';
  if (!url) return res.status(400).json({ success: false, error: 'url is required' });
  if (url.indexOf('http') !== 0) url = 'https://' + url;
  try { new URL(url); } catch(e) { return res.status(400).json({ success: false, error: 'Invalid URL' }); }

  var hostname = new URL(url).hostname;
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return res.status(400).json({ success: false, error: 'Local URLs cannot be captured from the server.' });
  }
  if (queue.length >= 3) return res.status(429).json({ success: false, error: 'Server busy. Try again shortly.' });

  res.setTimeout(180000);
  queue.push({ url, res });
  processQueue();
});

app.listen(PORT, () => console.log('[FigBridge] Server ready on port ' + PORT));
