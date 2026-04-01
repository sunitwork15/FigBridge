// FigBridge Capturer — Playwright-based DOM extractor
// Runs server-side: full CORS access, correct viewport, animations paused
'use strict';

const playwright = require('playwright');

// ── Skip these tags entirely ──────────────────────────────────
var SKIP_TAGS = {
  SCRIPT:1, STYLE:1, META:1, LINK:1, HEAD:1, NOSCRIPT:1,
  TEMPLATE:1, TITLE:1, BR:1, WBR:1, PARAM:1, SOURCE:1,
  TRACK:1, AREA:1, BASE:1, COL:1, OPTION:1, OPTGROUP:1,
  IFRAME:1, OBJECT:1, EMBED:1
};

var INLINE_DISPLAYS = {
  'inline':1, 'inline-block':1, 'inline-flex':1,
  'inline-grid':1, 'inline-table':1, 'contents':1, 'ruby':1
};

// ── Main export ────────────────────────────────────────────────
async function capture(url) {
  var browser = null;

  try {
    // Launch Playwright Chromium
    browser = await playwright.chromium.launch({
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--disable-gpu',
        '--font-render-hinting=none'
      ]
    });

    var context = await browser.newContext({
      viewport:          { width: 1440, height: 900 },
      deviceScaleFactor: 2,   // Retina quality screenshots
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    });

    var page = await context.newPage();

    // Block unnecessary resources to speed up load
    await page.route('**/*.{woff,woff2,ttf,otf}', function(route) {
      route.continue(); // Keep fonts — we need them for detection
    });
    await page.route('**/{analytics,gtm,googletagmanager,hotjar,intercom,drift,crisp}**', function(route) {
      route.abort(); // Block trackers — speed up load
    });

    // Navigate and wait for full load
    console.log('[Capturer] Loading:', url);
    await page.goto(url, {
      waitUntil: 'networkidle',
      timeout:   60000
    });

    // Extra wait for JS frameworks to hydrate
    await page.waitForTimeout(2000);

    // Dismiss cookie banners, modals
    await dismissOverlays(page);

    // ── CRITICAL: Pause ALL animations before capture ──────────
    await page.addStyleTag({ content: `
      *, *::before, *::after {
        animation-duration: 0.001ms !important;
        animation-delay: 0ms !important;
        transition-duration: 0.001ms !important;
        transition-delay: 0ms !important;
      }
    `});

    // Freeze carousels by removing their transform/translate
    await page.evaluate(function() {
      // Stop all Webflow interactions
      if (window.Webflow) {
        try { window.Webflow.destroy(); } catch(e) {}
      }
      // Stop Swiper, Slick, Splide carousels
      var carousels = document.querySelectorAll('[class*="swiper"],[class*="slick"],[class*="splide"],[class*="carousel"],[class*="slider"]');
      carousels.forEach(function(el) {
        el.style.transform = 'none';
        el.style.transition = 'none';
      });
      // Pause marquee/ticker animations
      var marquees = document.querySelectorAll('[class*="marquee"],[class*="ticker"],[class*="scroll"]');
      marquees.forEach(function(el) {
        el.style.animationPlayState = 'paused';
        el.style.transform = 'none';
      });
    });

    // Scroll through full page to trigger lazy loads
    await scrollFullPage(page);

    // Get page dimensions after full scroll
    var pageDimensions = await page.evaluate(function() {
      return {
        width:  Math.round(document.documentElement.scrollWidth),
        height: Math.round(document.documentElement.scrollHeight),
        viewportWidth:  window.innerWidth,
        viewportHeight: window.innerHeight,
        bgColor: (function() {
          var htmlBg = window.getComputedStyle(document.documentElement).backgroundColor;
          var bodyBg = window.getComputedStyle(document.body).backgroundColor;
          var t = 'rgba(0, 0, 0, 0)';
          return bodyBg !== t ? bodyBg : (htmlBg !== t ? htmlBg : '#ffffff');
        })()
      };
    });

    console.log('[Capturer] Page size:', pageDimensions.width, 'x', pageDimensions.height);

    // Scroll back to top before extraction
    await page.evaluate(function() { window.scrollTo(0, 0); });
    await page.waitForTimeout(300);

    // ── Extract the full DOM tree ──────────────────────────────
    console.log('[Capturer] Extracting DOM tree...');
    var domTree = await extractDomTree(page);

    // ── Fetch all assets server-side (no CORS) ─────────────────
    console.log('[Capturer] Fetching assets...');
    var assetMap = await fetchAllAssets(page, domTree);

    // ── Collect fonts ──────────────────────────────────────────
    var fonts = await collectFonts(page);

    // ── Take full-page screenshot for fallback ─────────────────
    console.log('[Capturer] Taking full-page screenshot...');
    var screenshotB64 = await takeFullPageScreenshot(page, pageDimensions);

    // Build H2F
    var h2f = {
      version: '4.0',
      meta: {
        url:        url,
        title:      await page.title(),
        capturedAt: new Date().toISOString(),
        pageSize:   pageDimensions,
        bgColor:    pageDimensions.bgColor
      },
      fonts:      fonts,
      assets:     assetMap,
      screenshot: screenshotB64,  // Full page screenshot as fallback
      tree:       domTree
    };

    console.log('[Capturer] Done. Nodes:', countNodes(domTree));
    return h2f;

  } finally {
    if (browser) await browser.close();
  }
}

// ── Dismiss cookie banners and overlays ───────────────────────
async function dismissOverlays(page) {
  var selectors = [
    '[class*="cookie"] button[class*="accept"]',
    '[class*="cookie"] button[class*="agree"]',
    '[id*="cookie"] button',
    '[class*="consent"] button[class*="accept"]',
    '[class*="gdpr"] button',
    'button[class*="close"]',
    '[aria-label="Close"]',
    '[data-dismiss="modal"]'
  ];
  for (var i = 0; i < selectors.length; i++) {
    try {
      var btn = await page.$(selectors[i]);
      if (btn) {
        await btn.click({ timeout: 1000 });
        await page.waitForTimeout(300);
      }
    } catch(e) {}
  }
}

// ── Scroll through full page to trigger lazy loads ────────────
async function scrollFullPage(page) {
  await page.evaluate(async function() {
    await new Promise(function(resolve) {
      var totalH = document.documentElement.scrollHeight;
      var step   = window.innerHeight;
      var pos    = 0;
      function scrollStep() {
        window.scrollTo(0, pos);
        pos += step;
        if (pos < totalH) {
          setTimeout(scrollStep, 100);
        } else {
          window.scrollTo(0, 0);
          setTimeout(resolve, 500);
        }
      }
      scrollStep();
    });
  });
  await page.waitForTimeout(1000);
}

// ── Extract DOM tree recursively via page.evaluate ────────────
async function extractDomTree(page) {
  // This runs inside the browser context — has full access to DOM
  var tree = await page.evaluate(function(skipTagsJson, inlineDisplaysJson) {
    var SKIP  = JSON.parse(skipTagsJson);
    var INLN  = JSON.parse(inlineDisplaysJson);
    var idCtr = 0;

    var FONT_WEIGHT_KEYWORDS = {
      'thin':100,'hairline':100,'extralight':200,'extra-light':200,
      'light':300,'normal':400,'regular':400,'medium':500,
      'semibold':600,'semi-bold':600,'bold':700,
      'extrabold':800,'extra-bold':800,'black':900,'heavy':900,
      'bolder':700,'lighter':300
    };

    function normWeight(w) {
      if (!w) return '400';
      var n = parseInt(w, 10);
      if (!isNaN(n)) return String(n);
      return String(FONT_WEIGHT_KEYWORDS[w.toLowerCase().trim()] || 400);
    }

    function parseLineHeight(style) {
      var lh = style.lineHeight;
      if (!lh || lh === 'normal') return 1.2;
      if (lh.indexOf('px') !== -1) {
        var px = parseFloat(lh);
        var fs = parseFloat(style.fontSize) || 16;
        return fs > 0 ? +(px / fs).toFixed(3) : 1.2;
      }
      var ratio = parseFloat(lh);
      return (!isNaN(ratio) && ratio > 0) ? +ratio.toFixed(3) : 1.2;
    }

    function parseBorderRadius(style) {
      return [
        parseFloat(style.borderTopLeftRadius)     || 0,
        parseFloat(style.borderTopRightRadius)    || 0,
        parseFloat(style.borderBottomRightRadius) || 0,
        parseFloat(style.borderBottomLeftRadius)  || 0
      ];
    }

    function parseBorder(style) {
      var sides = ['Top','Right','Bottom','Left'];
      for (var i = 0; i < sides.length; i++) {
        var s  = sides[i];
        var bw = parseFloat(style['border' + s + 'Width']) || 0;
        var bs = style['border' + s + 'Style'];
        var bc = style['border' + s + 'Color'];
        if (bw > 0 && bs !== 'none') return { width: bw, style: bs, color: bc };
      }
      return null;
    }

    function parseGradient(bgImage) {
      if (!bgImage || bgImage === 'none') return null;
      if (bgImage.indexOf('gradient') !== -1) return { type: 'gradient', value: bgImage };
      var m = bgImage.match(/url\(["']?([^"')]+)["']?\)/);
      if (m) return { type: 'image', url: m[1] };
      return null;
    }

    function getBlockText(el, style) {
      var display = style.display || '';
      var isBlock = !INLN[display] && display !== 'none';
      if (!isBlock) return null;
      if (el.children.length === 0) return (el.innerText || '').trim() || null;
      var allInline = true;
      for (var i = 0; i < el.children.length; i++) {
        var cs = window.getComputedStyle(el.children[i]);
        if (!INLN[cs.display]) { allInline = false; break; }
      }
      if (!allInline) return null;
      var text = (el.innerText || '').trim();
      return (text && text.length <= 2000) ? text : null;
    }

    function needsScreenshot(el, style) {
      // Elements that can't be faithfully reproduced — use screenshot
      if (style.filter && style.filter !== 'none') return true;
      if (style.backdropFilter && style.backdropFilter !== 'none') return true;
      var tag = el.tagName.toLowerCase();
      if (tag === 'video' || tag === 'canvas') return true;
      if (style.mixBlendMode && style.mixBlendMode !== 'normal') return true;
      return false;
    }

    function buildNode(el, parentAbsX, parentAbsY) {
      if (!el || el.nodeType !== Node.ELEMENT_NODE) return null;
      if (SKIP[el.tagName]) return null;

      var style = window.getComputedStyle(el);
      if (style.display === 'none') return null;
      if (style.visibility === 'hidden' || style.visibility === 'collapse') return null;
      if (parseFloat(style.opacity) === 0) return null;

      var rect = el.getBoundingClientRect();
      var w    = Math.round(rect.width);
      var h    = Math.round(rect.height);
      if (w < 1 && h < 1) return null;

      // Absolute page coordinates
      var pos    = style.position;
      var addScroll = (pos !== 'fixed');
      var absX   = Math.round(rect.left + (addScroll ? window.scrollX : 0));
      var absY   = Math.round(rect.top  + (addScroll ? window.scrollY : 0));

      // Position relative to PARENT (for nested rendering)
      var relX   = absX - parentAbsX;
      var relY   = absY - parentAbsY;

      var tag    = el.tagName.toLowerCase();
      var id     = 'n' + (++idCtr);
      var zIndex = parseInt(style.zIndex, 10) || 0;

      // ── Screenshot fallback ──────────────────────────────────
      if (needsScreenshot(el, style)) {
        return {
          id: id, tag: tag, type: 'screenshot-fallback',
          bbox: { x: relX, y: relY, absX: absX, absY: absY, w: w, h: h },
          zIndex: zIndex, screenshotClip: { x: absX, y: absY, w: w, h: h },
          children: []
        };
      }

      // ── IMG ─────────────────────────────────────────────────
      if (tag === 'img') {
        var src = el.currentSrc || el.src || '';
        if (!src) return null;
        var isLogo = (el.getAttribute('alt') || '').toLowerCase().indexOf('logo') !== -1
          || (src || '').toLowerCase().indexOf('logo') !== -1;
        return {
          id: id, tag: tag, type: 'image',
          bbox: { x: relX, y: relY, absX: absX, absY: absY, w: w, h: h },
          zIndex: zIndex,
          imageUrl: src, isLogo: isLogo, alt: el.alt || '',
          styles: { borderRadius: parseBorderRadius(style) },
          children: []
        };
      }

      // ── INLINE SVG ───────────────────────────────────────────
      if (tag === 'svg') {
        var clone = el.cloneNode(true);
        if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns','http://www.w3.org/2000/svg');
        var svgStr = new XMLSerializer().serializeToString(clone);
        return {
          id: id, tag: tag, type: 'vector',
          bbox: { x: relX, y: relY, absX: absX, absY: absY, w: w, h: h },
          zIndex: zIndex, svgData: svgStr, children: []
        };
      }

      // ── TEXT ─────────────────────────────────────────────────
      var textContent = getBlockText(el, style);
      if (textContent) {
        return {
          id: id, tag: tag, type: 'text',
          bbox: { x: relX, y: relY, absX: absX, absY: absY, w: w, h: h },
          zIndex: zIndex,
          text: {
            content:       textContent,
            fontFamily:    style.fontFamily,
            fontSize:      parseFloat(style.fontSize) || 16,
            fontWeight:    normWeight(style.fontWeight),
            fontStyle:     style.fontStyle || 'normal',
            lineHeight:    parseLineHeight(style),
            letterSpacing: parseFloat(style.letterSpacing) || 0,
            textAlign:     style.textAlign || 'left',
            textDecoration:style.textDecoration || 'none',
            textTransform: style.textTransform || 'none',
            color:         style.color || '#000000'
          },
          children: []
        };
      }

      // ── FRAME (container) ────────────────────────────────────
      var bg        = style.backgroundColor;
      var bgTrans   = (!bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent');
      var bgImage   = parseGradient(style.backgroundImage);
      var border    = parseBorder(style);
      var boxShadow = (style.boxShadow && style.boxShadow !== 'none') ? style.boxShadow : null;
      var borderRadius = parseBorderRadius(style);
      var hasRadius = borderRadius.some(function(v) { return v > 0; });
      var overflow  = style.overflow;
      var overflowX = style.overflowX;
      var overflowY = style.overflowY;
      var clips     = (overflow === 'hidden' || overflow === 'clip' ||
                       overflowX === 'hidden' || overflowY === 'hidden');

      var isVisible = !bgTrans || border || boxShadow || hasRadius || bgImage || clips;

      // Build children first regardless of visibility
      var children = [];
      for (var ci = 0; ci < el.children.length; ci++) {
        var child = buildNode(el.children[ci], absX, absY);
        if (child) children.push(child);
      }

      // Also capture ::before and ::after pseudo-elements
      var pseudo = capturePseudos(el, style, absX, absY, w, h, idCtr);
      if (pseudo.before) { children.unshift(pseudo.before); idCtr++; }
      if (pseudo.after)  { children.push(pseudo.after);    idCtr++; }

      // If not visible AND no children, skip entirely
      if (!isVisible && children.length === 0) return null;

      return {
        id: id, tag: tag, type: 'frame',
        bbox: { x: relX, y: relY, absX: absX, absY: absY, w: w, h: h },
        zIndex: zIndex,
        styles: {
          bgColor:      bgTrans ? null : bg,
          bgImage:      bgImage,
          bgSize:       style.backgroundSize,
          bgPosition:   style.backgroundPosition,
          bgRepeat:     style.backgroundRepeat,
          borderRadius: borderRadius,
          border:       border,
          boxShadow:    boxShadow,
          opacity:      parseFloat(style.opacity) || 1,
          overflow:     overflow,
          clips:        clips,
          filter:       (style.filter && style.filter !== 'none') ? style.filter : null
        },
        children: children
      };
    }

    function capturePseudos(el, parentStyle, parentAbsX, parentAbsY, parentW, parentH, idCounter) {
      var result = {};
      ['::before', '::after'].forEach(function(pseudo) {
        try {
          var ps = window.getComputedStyle(el, pseudo);
          if (!ps || !ps.content || ps.content === 'none' || ps.content === 'normal') return;
          if (ps.display === 'none') return;
          var content = ps.content.replace(/^['"]|['"]$/g, '');
          var bg = ps.backgroundColor;
          var hasBg = bg && bg !== 'rgba(0, 0, 0, 0)';
          if (!content && !hasBg) return;
          var pw = parseFloat(ps.width) || 0;
          var ph = parseFloat(ps.height) || 0;
          var key = pseudo === '::before' ? 'before' : 'after';
          result[key] = {
            id: 'p' + idCounter,
            tag: pseudo.replace('::', ''),
            type: content ? 'text' : 'frame',
            bbox: { x: 0, y: 0, absX: parentAbsX, absY: parentAbsY, w: Math.max(pw, parentW), h: Math.max(ph, 4) },
            zIndex: 0,
            styles: hasBg ? { bgColor: bg, borderRadius: [0,0,0,0], border: null, boxShadow: null, opacity: 1, clips: false } : null,
            text: content ? {
              content: content,
              fontFamily: ps.fontFamily,
              fontSize: parseFloat(ps.fontSize) || 14,
              fontWeight: String(parseInt(ps.fontWeight) || 400),
              fontStyle: ps.fontStyle || 'normal',
              lineHeight: 1.2, letterSpacing: 0,
              textAlign: ps.textAlign || 'left',
              textDecoration: 'none', textTransform: 'none',
              color: ps.color || '#000000'
            } : null,
            children: []
          };
        } catch(e) {}
      });
      return result;
    }

    // Start from body
    var bodyStyle  = window.getComputedStyle(document.body);
    var bodyRect   = document.body.getBoundingClientRect();
    var rootNode   = buildNode(document.body, 0, 0);
    return rootNode;

  }, JSON.stringify(SKIP_TAGS), JSON.stringify(INLINE_DISPLAYS));

  return tree;
}

// ── Fetch all assets server-side ──────────────────────────────
async function fetchAllAssets(page, tree) {
  // Collect all URLs that need fetching
  var urls = new Set();
  collectAssetUrls(tree, urls);

  var assetMap = {};
  var urlList  = Array.from(urls);
  console.log('[Capturer] Fetching', urlList.length, 'assets...');

  // Fetch in batches of 5 concurrently
  var batchSize = 5;
  for (var i = 0; i < urlList.length; i += batchSize) {
    var batch = urlList.slice(i, i + batchSize);
    var results = await Promise.allSettled(
      batch.map(function(url) { return fetchAsset(page, url); })
    );
    results.forEach(function(result, idx) {
      var url = batch[idx];
      if (result.status === 'fulfilled' && result.value) {
        assetMap[url] = result.value;
      } else {
        assetMap[url] = null;
      }
    });
  }

  return assetMap;
}

function collectAssetUrls(node, urls) {
  if (!node) return;
  if (node.imageUrl) urls.add(node.imageUrl);
  if (node.styles && node.styles.bgImage && node.styles.bgImage.type === 'image') {
    urls.add(node.styles.bgImage.url);
  }
  if (node.children) node.children.forEach(function(c) { collectAssetUrls(c, urls); });
}

async function fetchAsset(page, url) {
  if (!url || url.indexOf('data:') === 0) return url;
  try {
    // Use page.evaluate to fetch — has same origin context as the loaded page
    var result = await page.evaluate(async function(assetUrl) {
      try {
        var response = await fetch(assetUrl);
        if (!response.ok) return null;
        var contentType = response.headers.get('content-type') || 'image/png';
        var buffer      = await response.arrayBuffer();
        var bytes       = new Uint8Array(buffer);
        var binary      = '';
        for (var i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
        var b64 = btoa(binary);
        return 'data:' + contentType.split(';')[0] + ';base64,' + b64;
      } catch (e) {
        return null;
      }
    }, url);
    return result;
  } catch (e) {
    return null;
  }
}

// ── Take screenshot of specific regions for fallback ──────────
async function takeFullPageScreenshot(page, pageDimensions) {
  try {
    var screenshot = await page.screenshot({
      fullPage:    true,
      type:        'png',
      timeout:     30000
    });
    return 'data:image/png;base64,' + screenshot.toString('base64');
  } catch (e) {
    console.error('[Capturer] Screenshot failed:', e.message);
    return null;
  }
}

// ── Take screenshot of a specific clip region ─────────────────
async function takeClipScreenshot(page, clip) {
  try {
    var screenshot = await page.screenshot({
      clip:    { x: clip.x, y: clip.y, width: clip.w, height: clip.h },
      type:    'png',
      timeout: 10000
    });
    return 'data:image/png;base64,' + screenshot.toString('base64');
  } catch (e) {
    return null;
  }
}

// ── Collect fonts ─────────────────────────────────────────────
async function collectFonts(page) {
  return await page.evaluate(function() {
    var fonts = [];
    var seen  = {};
    // From computed styles on all text elements
    var textEls = document.querySelectorAll('h1,h2,h3,h4,h5,h6,p,span,a,li,button,label,td,th');
    textEls.forEach(function(el) {
      var style = window.getComputedStyle(el);
      var fam   = (style.fontFamily || '').split(',')[0].replace(/['"]/g,'').trim();
      if (fam && !seen[fam]) {
        seen[fam] = true;
        fonts.push({ family: fam, sources: [] });
      }
    });
    // From @font-face rules
    try {
      for (var i = 0; i < document.styleSheets.length; i++) {
        try {
          var rules = document.styleSheets[i].cssRules || [];
          for (var j = 0; j < rules.length; j++) {
            if (!(rules[j] instanceof CSSFontFaceRule)) continue;
            var fam = (rules[j].style.getPropertyValue('font-family')||'').replace(/['"]/g,'').trim();
            var src = rules[j].style.getPropertyValue('src');
            var wt  = rules[j].style.getPropertyValue('font-weight') || 'normal';
            var fs  = rules[j].style.getPropertyValue('font-style')  || 'normal';
            if (!fam) continue;
            var existing = null;
            for (var k = 0; k < fonts.length; k++) {
              if (fonts[k].family === fam) { existing = fonts[k]; break; }
            }
            if (existing) existing.sources.push({ src: src, weight: wt, style: fs });
            else if (!seen[fam]) {
              seen[fam] = true;
              fonts.push({ family: fam, sources: [{ src: src, weight: wt, style: fs }] });
            }
          }
        } catch(e) {}
      }
    } catch(e) {}
    return fonts;
  });
}

// ── Count nodes for logging ───────────────────────────────────
function countNodes(node) {
  if (!node) return 0;
  var count = 1;
  if (node.children) node.children.forEach(function(c) { count += countNodes(c); });
  return count;
}

module.exports = { capture };
