'use strict';

const puppeteer = require('puppeteer');

var SKIP_TAGS = {
  SCRIPT:1,STYLE:1,META:1,LINK:1,HEAD:1,NOSCRIPT:1,
  TEMPLATE:1,TITLE:1,BR:1,WBR:1,PARAM:1,SOURCE:1,
  TRACK:1,AREA:1,BASE:1,COL:1,OPTION:1,OPTGROUP:1,IFRAME:1
};

var INLINE_DISPLAYS = {
  'inline':1,'inline-block':1,'inline-flex':1,
  'inline-grid':1,'inline-table':1,'contents':1,'ruby':1
};

async function capture(url) {
  var browser = null;
  try {
    browser = await puppeteer.launch({
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--single-process'
      ]
    });

    var page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    await page.setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    // Block trackers to speed up load
    await page.setRequestInterception(true);
    page.on('request', req => {
      var url = req.url();
      if (url.includes('googletagmanager') || url.includes('hotjar') ||
          url.includes('intercom') || url.includes('analytics')) {
        req.abort();
      } else {
        req.continue();
      }
    });

    console.log('[Capturer] Loading:', url);
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForTimeout(2000);

    // Dismiss overlays
    await dismissOverlays(page);

    // Pause ALL animations
    await page.addStyleTag({ content: `
      *, *::before, *::after {
        animation-duration: 0.001ms !important;
        animation-delay: 0ms !important;
        transition-duration: 0.001ms !important;
        transition-delay: 0ms !important;
      }
    `});

    // Freeze carousels
    await page.evaluate(() => {
      if (window.Webflow) try { window.Webflow.destroy(); } catch(e) {}
      document.querySelectorAll('[class*="swiper"],[class*="slick"],[class*="carousel"],[class*="marquee"],[class*="ticker"]')
        .forEach(el => { el.style.transform = 'none'; el.style.transition = 'none'; el.style.animationPlayState = 'paused'; });
    });

    // Scroll full page for lazy loads
    await scrollPage(page);

    // Get page metadata
    var meta = await page.evaluate(() => {
      var bg = window.getComputedStyle(document.body).backgroundColor;
      var htmlBg = window.getComputedStyle(document.documentElement).backgroundColor;
      var t = 'rgba(0, 0, 0, 0)';
      return {
        width:   Math.round(document.documentElement.scrollWidth),
        height:  Math.round(document.documentElement.scrollHeight),
        bgColor: (bg !== t ? bg : (htmlBg !== t ? htmlBg : '#ffffff'))
      };
    });

    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(500);

    // Extract DOM tree
    console.log('[Capturer] Extracting DOM...');
    var tree = await page.evaluate(extractDOM, JSON.stringify(SKIP_TAGS), JSON.stringify(INLINE_DISPLAYS));

    // Fetch assets
    console.log('[Capturer] Fetching assets...');
    var assets = await fetchAssets(page, tree);

    // Collect fonts
    var fonts = await page.evaluate(collectFontsInPage);

    // Full page screenshot
    console.log('[Capturer] Screenshot...');
    var shot = await page.screenshot({ fullPage: true, type: 'jpeg', quality: 85 });
    var screenshotB64 = 'data:image/jpeg;base64,' + shot.toString('base64');

    var title = await page.title();

    console.log('[Capturer] Done. Nodes:', countNodes(tree));

    return {
      version: '4.0',
      meta: { url, title, capturedAt: new Date().toISOString(), pageSize: meta, bgColor: meta.bgColor },
      fonts,
      assets,
      screenshot: screenshotB64,
      tree
    };

  } finally {
    if (browser) await browser.close();
  }
}

async function dismissOverlays(page) {
  var selectors = [
    '[class*="cookie"] button', '[id*="cookie"] button',
    '[class*="consent"] button', 'button[aria-label*="close" i]',
    'button[aria-label*="accept" i]', '[data-dismiss="modal"]'
  ];
  for (var sel of selectors) {
    try { var el = await page.$(sel); if (el) { await el.click(); await page.waitForTimeout(300); } } catch(e) {}
  }
}

async function scrollPage(page) {
  await page.evaluate(async () => {
    await new Promise(resolve => {
      var total = document.documentElement.scrollHeight;
      var step  = window.innerHeight;
      var pos   = 0;
      var tick  = () => {
        window.scrollTo(0, pos);
        pos += step;
        if (pos < total) setTimeout(tick, 80);
        else { window.scrollTo(0, 0); setTimeout(resolve, 500); }
      };
      tick();
    });
  });
  await page.waitForTimeout(800);
}

// ── DOM extractor — runs inside browser context ───────────────
function extractDOM(skipTagsJson, inlineDisplaysJson) {
  var SKIP = JSON.parse(skipTagsJson);
  var INLN = JSON.parse(inlineDisplaysJson);
  var ctr  = 0;

  var FW = {'thin':100,'hairline':100,'extralight':200,'light':300,'normal':400,
            'regular':400,'medium':500,'semibold':600,'bold':700,'extrabold':800,'black':900,'bolder':700,'lighter':300};

  function fw(w) {
    if (!w) return '400';
    var n = parseInt(w);
    if (!isNaN(n)) return String(n);
    return String(FW[w.toLowerCase().trim()] || 400);
  }

  function lh(style) {
    var v = style.lineHeight;
    if (!v || v === 'normal') return 1.2;
    if (v.includes('px')) { var fs = parseFloat(style.fontSize)||16; return fs > 0 ? +(parseFloat(v)/fs).toFixed(3) : 1.2; }
    var r = parseFloat(v);
    return (!isNaN(r) && r > 0) ? +r.toFixed(3) : 1.2;
  }

  function br(style) {
    return [
      parseFloat(style.borderTopLeftRadius)||0,
      parseFloat(style.borderTopRightRadius)||0,
      parseFloat(style.borderBottomRightRadius)||0,
      parseFloat(style.borderBottomLeftRadius)||0
    ];
  }

  function border(style) {
    for (var s of ['Top','Right','Bottom','Left']) {
      var w = parseFloat(style['border'+s+'Width'])||0;
      if (w > 0 && style['border'+s+'Style'] !== 'none')
        return { width:w, style:style['border'+s+'Style'], color:style['border'+s+'Color'] };
    }
    return null;
  }

  function bgImage(val) {
    if (!val || val === 'none') return null;
    if (val.includes('gradient')) return { type:'gradient', value:val };
    var m = val.match(/url\(["']?([^"')]+)["']?\)/);
    return m ? { type:'image', url:m[1] } : null;
  }

  function needsShot(el, style) {
    if (style.filter && style.filter !== 'none') return true;
    if (style.backdropFilter && style.backdropFilter !== 'none') return true;
    var tag = el.tagName.toLowerCase();
    return tag === 'video' || tag === 'canvas';
  }

  function blockText(el, style) {
    if (INLN[style.display] || style.display === 'none') return null;
    if (el.children.length === 0) return (el.innerText||'').trim() || null;
    for (var i = 0; i < el.children.length; i++) {
      if (!INLN[window.getComputedStyle(el.children[i]).display]) return null;
    }
    var t = (el.innerText||'').trim();
    return (t && t.length <= 2000) ? t : null;
  }

  function walk(el, pAbsX, pAbsY) {
    if (!el || el.nodeType !== 1) return null;
    if (SKIP[el.tagName]) return null;
    var style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return null;
    if (parseFloat(style.opacity) === 0) return null;

    var rect = el.getBoundingClientRect();
    var w = Math.round(rect.width), h = Math.round(rect.height);
    if (w < 1 && h < 1) return null;

    var fixed  = style.position === 'fixed';
    var absX   = Math.round(rect.left  + (fixed ? 0 : window.scrollX));
    var absY   = Math.round(rect.top   + (fixed ? 0 : window.scrollY));
    var relX   = absX - pAbsX;
    var relY   = absY - pAbsY;
    var tag    = el.tagName.toLowerCase();
    var id     = 'n'+(++ctr);
    var zi     = parseInt(style.zIndex)||0;

    if (needsShot(el, style)) {
      return { id, tag, type:'screenshot-fallback', zIndex:zi,
        bbox:{ x:relX, y:relY, absX, absY, w, h }, children:[] };
    }

    if (tag === 'img') {
      var src = el.currentSrc || el.src || '';
      if (!src) return null;
      return { id, tag, type:'image', zIndex:zi,
        bbox:{ x:relX, y:relY, absX, absY, w, h },
        imageUrl:src, isLogo:(el.alt||'').toLowerCase().includes('logo')||src.toLowerCase().includes('logo'),
        alt:el.alt||'', styles:{ borderRadius:br(style) }, children:[] };
    }

    if (tag === 'svg') {
      var clone = el.cloneNode(true);
      if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns','http://www.w3.org/2000/svg');
      return { id, tag, type:'vector', zIndex:zi,
        bbox:{ x:relX, y:relY, absX, absY, w, h },
        svgData: new XMLSerializer().serializeToString(clone), children:[] };
    }

    var txt = blockText(el, style);
    if (txt) {
      return { id, tag, type:'text', zIndex:zi,
        bbox:{ x:relX, y:relY, absX, absY, w, h },
        text:{ content:txt, fontFamily:style.fontFamily,
          fontSize:parseFloat(style.fontSize)||16, fontWeight:fw(style.fontWeight),
          fontStyle:style.fontStyle||'normal', lineHeight:lh(style),
          letterSpacing:parseFloat(style.letterSpacing)||0,
          textAlign:style.textAlign||'left',
          textDecoration:style.textDecoration||'none',
          textTransform:style.textTransform||'none',
          color:style.color||'#000' }, children:[] };
    }

    var bg      = style.backgroundColor;
    var bgTrans = !bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent';
    var bgi     = bgImage(style.backgroundImage);
    var brd     = border(style);
    var shadow  = (style.boxShadow && style.boxShadow !== 'none') ? style.boxShadow : null;
    var radius  = br(style);
    var hasR    = radius.some(v => v > 0);
    var clips   = ['hidden','clip'].includes(style.overflow) || style.overflowX === 'hidden' || style.overflowY === 'hidden';
    var visible = !bgTrans || brd || shadow || hasR || bgi || clips;

    var children = [];
    for (var i = 0; i < el.children.length; i++) {
      var c = walk(el.children[i], absX, absY);
      if (c) children.push(c);
    }

    // Pseudo elements
    for (var pseudo of ['::before','::after']) {
      try {
        var ps = window.getComputedStyle(el, pseudo);
        if (ps && ps.content && ps.content !== 'none' && ps.content !== 'normal' && ps.display !== 'none') {
          var ct = ps.content.replace(/^['"]|['"]$/g,'');
          if (ct) {
            var key = pseudo === '::before' ? 'before' : 'after';
            var pn = { id:'p'+(++ctr), tag:pseudo.replace('::',''), type:'text', zIndex:0,
              bbox:{ x:0, y:0, absX, absY, w:parseFloat(ps.width)||w, h:parseFloat(ps.height)||16 },
              text:{ content:ct, fontFamily:ps.fontFamily, fontSize:parseFloat(ps.fontSize)||14,
                fontWeight:fw(ps.fontWeight), fontStyle:ps.fontStyle||'normal',
                lineHeight:1.2, letterSpacing:0, textAlign:ps.textAlign||'left',
                textDecoration:'none', textTransform:'none', color:ps.color||'#000' }, children:[] };
            pseudo === '::before' ? children.unshift(pn) : children.push(pn);
          }
        }
      } catch(e) {}
    }

    if (!visible && children.length === 0) return null;

    return { id, tag, type:'frame', zIndex:zi,
      bbox:{ x:relX, y:relY, absX, absY, w, h },
      styles:{ bgColor:bgTrans?null:bg, bgImage:bgi, bgSize:style.backgroundSize,
        bgPosition:style.backgroundPosition, bgRepeat:style.backgroundRepeat,
        borderRadius:radius, border:brd, boxShadow:shadow,
        opacity:parseFloat(style.opacity)||1, clips }, children };
  }

  return walk(document.body, 0, 0);
}

// ── Collect fonts — runs inside browser ──────────────────────
function collectFontsInPage() {
  var fonts = [], seen = {};
  document.querySelectorAll('h1,h2,h3,h4,h5,h6,p,span,a,li,button,label').forEach(el => {
    var fam = (window.getComputedStyle(el).fontFamily||'').split(',')[0].replace(/['"]/g,'').trim();
    if (fam && !seen[fam]) { seen[fam]=true; fonts.push({ family:fam, sources:[] }); }
  });
  try {
    for (var ss of document.styleSheets) {
      try {
        for (var r of ss.cssRules||[]) {
          if (r instanceof CSSFontFaceRule) {
            var fam = (r.style.getPropertyValue('font-family')||'').replace(/['"]/g,'').trim();
            var src = r.style.getPropertyValue('src');
            var wt  = r.style.getPropertyValue('font-weight')||'400';
            var fs  = r.style.getPropertyValue('font-style')||'normal';
            if (!fam) continue;
            var ex = fonts.find(f => f.family === fam);
            if (ex) ex.sources.push({ src, weight:wt, style:fs });
            else if (!seen[fam]) { seen[fam]=true; fonts.push({ family:fam, sources:[{src,weight:wt,style:fs}] }); }
          }
        }
      } catch(e) {}
    }
  } catch(e) {}
  return fonts;
}

// ── Fetch all assets ──────────────────────────────────────────
async function fetchAssets(page, tree) {
  var urls = new Set();
  collectUrls(tree, urls);
  var list   = Array.from(urls);
  var assets = {};
  var BATCH  = 5;
  for (var i = 0; i < list.length; i += BATCH) {
    var batch   = list.slice(i, i + BATCH);
    var results = await Promise.allSettled(batch.map(u => fetchOne(page, u)));
    results.forEach((r, idx) => { assets[batch[idx]] = r.status === 'fulfilled' ? r.value : null; });
  }
  return assets;
}

function collectUrls(node, set) {
  if (!node) return;
  if (node.imageUrl) set.add(node.imageUrl);
  if (node.styles && node.styles.bgImage && node.styles.bgImage.type === 'image') set.add(node.styles.bgImage.url);
  if (node.children) node.children.forEach(c => collectUrls(c, set));
}

async function fetchOne(page, url) {
  if (!url || url.startsWith('data:')) return url;
  try {
    var result = await page.evaluate(async (u) => {
      try {
        var r = await fetch(u);
        if (!r.ok) return null;
        var ct  = r.headers.get('content-type') || 'image/png';
        var buf = await r.arrayBuffer();
        var b   = new Uint8Array(buf);
        var bin = ''; for (var i = 0; i < b.length; i++) bin += String.fromCharCode(b[i]);
        return 'data:' + ct.split(';')[0] + ';base64,' + btoa(bin);
      } catch(e) { return null; }
    }, url);
    return result;
  } catch(e) { return null; }
}

function countNodes(n) {
  if (!n) return 0;
  var c = 1;
  if (n.children) n.children.forEach(x => c += countNodes(x));
  return c;
}

module.exports = { capture };
