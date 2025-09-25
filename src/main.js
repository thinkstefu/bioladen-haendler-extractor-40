import { Actor, Dataset, KeyValueStore, log } from 'apify';
import { chromium } from 'playwright';
import fs from 'fs/promises';

const START_URL = 'https://www.bioladen.de/bio-haendler-suche';

async function loadPlzList(useKvPlz, maxCities) {
  if (useKvPlz) {
    try {
      const store = await KeyValueStore.open();
      const buf = await store.getValue('plz_cities.txt', { buffer: true });
      if (buf && buf.length) {
        return buf.toString('utf-8')
          .split(/\r?\n/)
          .map(s => s.replace(/#.*/, '').trim())
          .filter(Boolean)
          .slice(0, maxCities);
      }
    } catch {}
    log.warning('useKvPlz=true, aber plz_cities.txt nicht im KV gefunden – fallback auf lokale Datei.');
  }
  try {
    const url = new URL('../data/plz_cities.txt', import.meta.url);
    const txt = await fs.readFile(url, 'utf-8');
    return txt.split(/\r?\n/)
      .map(s => s.replace(/#.*/, '').trim())
      .filter(Boolean)
      .slice(0, maxCities);
  } catch (e) {
    log.error('Konnte data/plz_cities.txt nicht lesen:', e);
    return ['20095'];
  }
}

async function acceptCookies(page) {
  const sels = [
    'button:has-text("Akzeptieren")',
    'button:has-text("Einverstanden")',
    'button:has-text("Zustimmen")',
    'button:has-text("Alle akzeptieren")',
    '[aria-label*="akzeptieren" i]',
  ];
  for (const sel of sels) {
    const btn = page.locator(sel);
    if (await btn.count()) { await btn.first().click({ timeout: 1500 }).catch(()=>{}); }
  }
  for (const frame of page.frames()) {
    try {
      const fb = frame.locator('button:has-text("Akzeptieren"), button:has-text("Alle akzeptieren")');
      if (await fb.count()) { await fb.first().click({ timeout: 1500 }).catch(()=>{}); }
    } catch {}
  }
}

const INPUT_SEL = 'input[name="tx_biohandel_plg[searchplz]"], input[placeholder*="Postleitzahl" i], input[aria-label*="Postleitzahl" i], input[placeholder*="PLZ" i]';

async function fillZip(page, zip) {
  const loc = page.locator(INPUT_SEL).first();
  try {
    await loc.scrollIntoViewIfNeeded();
    await loc.waitFor({ state: 'attached', timeout: 10000 });
    await loc.focus({ timeout: 1500 }).catch(() => {});
    if (await loc.isVisible()) {
      await loc.fill('');
      await loc.type(String(zip), { delay: 25 });
      return;
    }
  } catch {}
  // JS fallback
  await page.evaluate(({ value, sel }) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error('ZIP input not found');
    el.removeAttribute('disabled');
    el.style.display = 'block';
    el.style.visibility = 'visible';
    el.style.opacity = '1';
    el.value = String(value);
    ['input','change','keyup'].forEach(e => el.dispatchEvent(new Event(e, { bubbles: true })));
  }, { value: String(zip), sel: INPUT_SEL });
}

async function ensureFilters(page) {
  // Best-effort: ensure all 3 are active (if present)
  for (const label of ['Bioläden', 'Marktstände', 'Lieferservice']) {
    try {
      const lab = page.locator(`text=${label}`).first();
      if (await lab.count()) { await lab.click({ timeout: 500 }).catch(()=>{}); }
    } catch {}
  }
}

async function submitSearch(page) {
  const input = page.locator(INPUT_SEL).first();
  try { await input.focus({ timeout: 500 }); } catch {}
  try { await page.keyboard.press('Enter'); } catch {}

  const btn = page.locator('form:has(input[name="tx_biohandel_plg[searchplz]"]) button[type="submit"], button:has-text("Händler finden"), button:has-text("BIO-HÄNDLER FINDEN"), button:has-text("Suchen")').first();
  if (await btn.count()) { await btn.click().catch(()=>{}); return; }

  await page.evaluate((sel) => {
    const input = document.querySelector(sel) || document.querySelector('input[placeholder*="PLZ" i]');
    const form = input ? input.form : document.querySelector('form');
    if (form && form.requestSubmit) form.requestSubmit();
    else if (form) form.submit();
  }, INPUT_SEL);
}

async function waitForResults(page) {
  try { await page.waitForLoadState('networkidle', { timeout: 15000 }); } catch {}
  // wait for details links or typical cards
  const candidates = [
    'a:has-text("Details")',
    '.dealer, .dealer-item, .bh-dealer, .result, .entry, .store, [data-dealer]',
  ];
  for (let i=0;i<30;i++) {
    let found = false;
    for (const sel of candidates) {
      const cnt = await page.locator(sel).count().catch(()=>0);
      if (cnt > 0) { found = true; break; }
    }
    if (found) return;
    await page.waitForTimeout(500);
  }
}

function normalizeSpace(s) { return (s || '').replace(/[\s\u00A0]+/g, ' ').trim(); }

function parseAddr(raw) {
  const parts = (raw || '').split(/\n|·|\|/).map(normalizeSpace).filter(Boolean);
  let street=null, zip=null, city=null;
  if (parts.length >= 2) {
    street = parts[0];
    const m = parts[1].match(/(\d{5})\s+(.+)/);
    if (m) { zip=m[1]; city=m[2]; } else { city = parts[1]; }
  }
  return { street, zip, city };
}

async function collectListCards(page) {
  // return array of {containerLocator, detailsHref?, preview fields}
  const cards = [];
  const items = page.locator('article, li, .card, .result, .dealer, .entry, .store');
  const count = await items.count().catch(()=>0);
  for (let i=0;i<count;i++) {
    const n = items.nth(i);
    const text = await n.textContent().catch(()=> '');
    if (!/(\d{5})\s+[A-Za-zÄÖÜäöüß-]+/.test(text || '')) continue;

    let detailsHref = null;
    try {
      const link = n.locator('a:has-text("Details")').first();
      if (await link.count()) {
        const href = await link.getAttribute('href').catch(()=>null);
        if (href) detailsHref = href;
      }
    } catch {}

    let addrText = '';
    try {
      const cand = await n.locator('p, .address, address, .addr, .contact').allTextContents();
      addrText = cand.map(normalizeSpace).find(x => /\b\d{5}\b/.test(x)) || cand[0] || '';
    } catch {}

    let name = '';
    try {
      const t = await n.locator('h3, h2, .title, .name, [class*="title"]').first().textContent();
      name = normalizeSpace(t);
    } catch {}

    cards.push({ idx: i, detailsHref, name, addrText });
  }
  return cards;
}

async function openInNewPage(context, baseUrl, href) {
  const url = new URL(href, baseUrl).toString();
  const p = await context.newPage();
  await p.goto(url, { waitUntil: 'domcontentloaded' });
  try { await p.waitForLoadState('networkidle', { timeout: 8000 }); } catch {}
  return p;
}

async function extractDetails(pageLike) {
  // pageLike is a Page or Frame/Page from overlay
  const text = await pageLike.content();
  // Using evaluate to parse
  const data = await pageLike.evaluate(() => {
    const norm = (s) => (s || '').replace(/[\s\u00A0]+/g, ' ').trim();
    const txt = document.body.innerText || '';
    const email = (txt.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i) || [null])[0];
    const phone = (txt.match(/\+?\d[\d\s\-\(\)]{6,}/) || [null])[0];
    const websiteEl = document.querySelector('a[href^="http"]:not([href*="facebook.com"]):not([href*="instagram.com"])');
    const website = websiteEl ? websiteEl.href : null;

    // Address: try dedicated block
    let addr = '';
    const addrCand = Array.from(document.querySelectorAll('address, .address, .addr, .contact, p')).map(e => norm(e.textContent)).filter(Boolean);
    addr = addrCand.find(x => /\b\d{5}\b/.test(x)) || addrCand[0] || '';

    const titleEl = document.querySelector('h1, h2, .title, .headline');
    const name = norm(titleEl ? titleEl.textContent : '');

    const opening = (() => {
      const m = txt.match(/(Mo|Di|Mi|Do|Fr|Sa|So)[^\n]{0,80}\d{1,2}[:\.]\d{2}/i);
      return m ? m[0] : null;
    })();

    return { name, addr, email: email && norm(email), phone: phone && norm(phone), website, opening };
  });
  return data;
}

function makeRecord(base, more) {
  const { street, zip, city } = parseAddr(more.addr || base.addrText || '');
  return {
    name: more.name || base.name || null,
    street, zip: zip || base.zip || null, city: city || null,
    country: 'DE',
    lat: null, lng: null,
    phone: more.phone || null,
    email: more.email || null,
    website: more.website || null,
    openingHours: more.opening || null,
    detailUrl: base.detailUrl || base.detailsHref || null,
    source: 'bioladen.de',
    scrapedAt: new Date().toISOString(),
    distanceKm: null,
    category: null
  };
}

function dedupKey(item, mode) {
  if (mode === 'detailUrl' && item.detailUrl) return item.detailUrl.toLowerCase().trim();
  return `${(item.name||'').toLowerCase().trim()}|${(item.street||'').toLowerCase().trim()}|${(item.zip||'').trim()}`;
}

await Actor.main(async () => {
  const input = await Actor.getInput() || {};
  const { radiusKm=25, deduplicateBy='detailUrl', useKvPlz=false, maxCities=9999 } = input;

  log.setLevel(log.LEVELS.INFO);
  log.info('Bioladen.de – Großstadt-PLZ (sequenziell) startet…');

  const plzList = await loadPlzList(useKvPlz, maxCities);
  log.info(`PLZ geladen: ${plzList.length}`);

  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage'] });
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.goto(START_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(()=>{});
  await acceptCookies(page).catch(()=>{});

  const seen = new Set();
  let idxCity = 0;

  for (const zip of plzList) {
    idxCity++;
    log.info(`>> [${idxCity}/${plzList.length}] ${zip}: suche…`);
    try {
      // Scroll to top each iteration
      await page.evaluate(() => window.scrollTo(0,0)).catch(()=>{});
      await fillZip(page, zip);
      await ensureFilters(page);
      await submitSearch(page);
      await waitForResults(page);

      // Collect cards
      const cards = await collectListCards(page);

      let saved=0, dropped=0;
      for (const card of cards) {
        let detailUrl = card.detailsHref;
        let detailPage = null;

        if (detailUrl) {
          detailPage = await openInNewPage(context, page.url(), detailUrl);
        } else {
          // Click in-place details, then read overlay
          try {
            const container = page.locator('article, li, .card, .result, .dealer, .entry, .store').nth(card.idx);
            const link = container.locator('a:has-text("Details")').first();
            await link.click({ timeout: 3000 });
            // try dialog or expanded section
            const dlg = page.locator('dialog[open], [role="dialog"], .modal:visible');
            if (await dlg.count()) {
              const data = await extractDetails(dlg.first());
              const record = makeRecord({ ...card, detailUrl: null }, data);
              const key = dedupKey(record, deduplicateBy);
              if (!seen.has(key)) { await Dataset.pushData(record); seen.add(key); saved++; } else dropped++;
              // try close
              await page.keyboard.press('Escape').catch(()=>{});
              continue;
            }
          } catch {}
        }

        if (detailPage) {
          const data = await extractDetails(detailPage);
          const record = makeRecord({ ...card, detailUrl }, data);
          const key = dedupKey(record, deduplicateBy);
          if (!seen.has(key)) { await Dataset.pushData(record); seen.add(key); saved++; } else dropped++;
          await detailPage.close().catch(()=>{});
        }
      }

      log.info(`<< ${zip}: saved=${saved}, dedup_dropped=${dropped}`);
    } catch (e) {
      log.warning(`PLZ ${zip}: Fehler – ${e.message}`);
      try { await page.screenshot({ path: `debug_${zip}.png`, fullPage: true }); } catch {}
      try {
        const html = await page.content();
        const store = await KeyValueStore.open();
        await store.setValue(`debug_${zip}.html`, html, { contentType: 'text/html; charset=utf-8' });
      } catch {}
    }
  }

  await browser.close();
  log.info('Fertig.');
});
