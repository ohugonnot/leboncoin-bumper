// Drives a single tab through the weekly bump cycle: scrape → delete → repost.
// Critical rule, learned during E2E mapping: NEVER navigate back in the deposit wizard
// after a step has been submitted. Going back and re-submitting creates a duplicate listing.

import { normalizeAd } from './my-ads.js';
import { PACING, jitter, sleep } from './pacing.js';

const LBC = 'https://www.leboncoin.fr';
const LISTINGS_URL = `${LBC}/compte/part/mes-annonces`;
const DEPOSIT_URL = `${LBC}/deposer-une-annonce`;
const DASHBOARD_API = 'https://api.leboncoin.fr/api/dashboard/v1/search';

// Human-like pause after a tab loads, before the first API fetch — lets the
// DataDome sensor validate the session cookie first.
const warmup = () => sleep(jitter(PACING.warmup[0], PACING.warmup[1]));

export async function runCycle({ trigger }) {
  const { settings } = await chrome.storage.local.get('settings');
  const skipDelete = settings.skipDeleteForTest === true;
  await log(`▶ Cycle started (${trigger}). dryRun=${settings.dryRun}${skipDelete ? ' [skipDelete]' : ''}, onlyAdIds=${JSON.stringify(settings.onlyAdIds)}`);

  let tab;
  let success = 0, failed = 0;
  try {
    tab = await chrome.tabs.create({ url: LISTINGS_URL, active: true });
    await waitForTabLoad(tab.id);

    const { listings } = await scrapeListings(tab.id);
    await log(`Found ${listings.length} listing(s).`);

    let targets = settings.onlyAdIds?.length
      ? listings.filter(l => settings.onlyAdIds.includes(l.id))
      : listings;

    // Paused listings can't be edited via /editer (leboncoin returns an error page).
    // They have to be reactivated by the user first.
    const paused = targets.filter(l => /pause/i.test(l.status || ''));
    if (paused.length) {
      await log(`⚠ ${paused.length} annonce(s) en pause ignorée(s) (à réactiver sur leboncoin avant bump) : ${paused.map(p => p.id).join(', ')}`);
      targets = targets.filter(l => !/pause/i.test(l.status || ''));
    }

    if (!targets.length) {
      await log('Aucune annonce à traiter. Rien à faire.');
      await persistCycleResult({ trigger, count: 0, success: 0, failed: 0 });
      return { ok: true, processed: 0, skipped: paused.length };
    }

    const total = targets.length;
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      await chrome.storage.local.set({
        bumpProgress: { adIndex: i + 1, adTotal: total, adTitle: target.title, phase: 'scrape', at: Date.now() }
      });
      await log(`— Listing ${target.id} ("${target.title.slice(0, 40)}", cat=${target.catSlug})`);
      try {
        const data = await scrapeEditPage(tab.id, target.id);
        data.catSlug = target.catSlug;
        await log(`  scraped: ${data.photos.length} photos, ${data.body.length} body chars`);

        const { listingEdits = {} } = await chrome.storage.local.get('listingEdits');
        const edit = listingEdits[target.id];
        if (edit) {
          if (edit.subject) data.subject = edit.subject;
          if (edit.body) data.body = edit.body;
          if (edit.price) data.price = edit.price;
          await log(`  [edit] Annonce modifiée localement : ${Object.keys(edit).filter(k => edit[k]).join(', ')}`);
        }

        if (settings.dryRun) {
          await log('  [dry-run] would delete + repost. Skipping.');
          success++;
          continue;
        }

        await deleteThenRepost(target.id, data, {
          remove: async () => {
            if (skipDelete) {
              await log('  [skipDelete] delete skipped — testing wizard only. L\'annonce originale reste en ligne, un doublon va être créé.');
              return;
            }
            await chrome.storage.local.set({
              bumpProgress: { adIndex: i + 1, adTotal: total, adTitle: target.title, phase: 'delete', at: Date.now() }
            });
            await deleteListing(tab.id, target.id);
            await log('  deleted.');
            // La tab est sur la page de confirmation de suppression. Sans re-naviguer
            // vers /mes-annonces (état neutre), le wizard de dépôt qui suit hérite
            // d'un état bizarre et timeout silencieusement au step location.
            // Bug observé en mai 2026 — fix : navigation explicite + petit sleep.
            await navigate(tab.id, LISTINGS_URL);
            await sleep(1500);
          },
          repost: async () => {
            await chrome.storage.local.set({
              bumpProgress: { adIndex: i + 1, adTotal: total, adTitle: target.title, phase: 'repost', at: Date.now() }
            });
            await repostListing(tab.id, data);
          },
        });
        success++;
      } catch (itemErr) {
        failed++;
        await log(`  ✗ failed: ${itemErr.message}`);
      }
    }

    await log(`✓ Cycle done. ${success} success, ${failed} failed.`);
    await persistCycleResult({ trigger, count: total, success, failed });
    return { ok: true, processed: total, success, failed };
  } catch (err) {
    await log(`✗ Cycle failed: ${err.message}`);
    await persistCycleResult({ trigger, count: 0, success, failed });
    return { ok: false, error: err.message, success, failed };
  } finally {
    await chrome.storage.local.remove('bumpProgress');
    if (tab?.id) {
      const { settings: s } = await chrome.storage.local.get('settings');
      if (!s.dryRun) await chrome.tabs.remove(tab.id).catch(() => {});
    }
  }
}

async function persistCycleResult({ trigger, count, success, failed }) {
  const lastRun = { ts: Date.now(), trigger, count, success, failed };
  const { bumpHistory = [] } = await chrome.storage.local.get('bumpHistory');
  const nextHistory = [lastRun, ...bumpHistory].slice(0, 20);
  await chrome.storage.local.set({ lastBumpRun: lastRun, bumpHistory: nextHistory });
}

/**
 * Scrape the listings on the given tab. The tab MUST already be on /mes-annonces
 * and fully loaded — the caller is responsible for navigation + waiting.
 */
async function scrapeListings(tabId) {
  // Make sure cards have actually rendered (SPA hydration can lag past status=complete)
  await waitForSelector(tabId, 'li[data-qa-id="ad_item_container"]', 10000).catch(() => {});
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const dedupHalf = (s) => {
        s = (s || '').trim().replace(/\s+/g, ' ');
        if (s.length < 20) return s;
        const probeLen = Math.min(30, Math.floor(s.length / 3));
        const probe = s.slice(0, probeLen);
        const second = s.indexOf(probe, probeLen);
        return second > 0 ? s.slice(0, second).trim() : s;
      };
      const listings = [...document.querySelectorAll('li[data-qa-id="ad_item_container"]')].map(card => {
        const link = card.querySelector('a[href*="/ad/"]');
        const href = link?.getAttribute('href') || '';
        const m = href.match(/^\/ad\/([^/]+)\/(\d+)$/);
        const img = card.querySelector('img')?.src || null;
        const title = dedupHalf(link?.textContent || '');
        // Status detection: the card contains action buttons that imply state.
        // "Mettre en pause" button → ad is currently online.
        // "Mettre en ligne" / "Réactiver" / "Republier" → ad is paused.
        // Earlier regex matched the action button text and produced false positives
        // ("Mettre en pause" matches /En pause/i → all ads flagged as paused).
        const btnTexts = [...card.querySelectorAll('button')].map(b => b.textContent.trim());
        const hasPauseAction = btnTexts.some(t => /^mettre en pause$/i.test(t));
        const hasResumeAction = btnTexts.some(t => /mettre en ligne|r[ée]activer|republier/i.test(t));
        let statusText = null;
        if (hasResumeAction) statusText = 'En pause';
        else if (hasPauseAction) statusText = 'En ligne';
        else if (/En cours de v[ée]rification/i.test(card.textContent)) statusText = 'En cours de vérification';
        else if (/Expir[ée]e/i.test(card.textContent)) statusText = 'Expirée';
        return { id: m?.[2], catSlug: m?.[1] || null, title, href, thumbnail: img, status: statusText };
      }).filter(x => x.id);
      // Pseudo : the listings page header shows "Bonjour <pseudo>" or similar.
      // We probe a few possible selectors; null is fine, it's just a nice-to-have.
      let pseudo = null;
      try {
        pseudo = document.body.innerText.match(/Bonjour\s+([A-Za-zÀ-ÿ0-9_\-\.\s]{2,30})/)?.[1]?.trim()
              || document.querySelector('[data-qa-id="user-pseudo"], [data-test-id="account-name"]')?.textContent?.trim()
              || null;
      } catch { /* ignore */ }
      return { listings, pseudo };
    }
  });
  return result;
}

/**
 * Standalone helper: open a background tab on /mes-annonces, scrape the list,
 * close the tab. Used by the popup's listings picker.
 *
 * @returns {Promise<{listings: object[], fetchedAt: string}>}
 */
export async function listUserAds() {
  const tab = await chrome.tabs.create({ url: LISTINGS_URL, active: false });
  try {
    await waitForTabLoad(tab.id);
    await warmup();
    const { listings, pseudo } = await scrapeListings(tab.id);
    return { listings, pseudo, fetchedAt: new Date().toISOString() };
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

/**
 * Fetch all of the user's own listings via the private dashboard API.
 * Must run via a real leboncoin tab — same reason as fetchInboxViaTab (DataDome).
 *
 * Paginates automatically until all ads are fetched (offset >= total).
 *
 * @returns {Promise<{listings: object[], pseudo: string|null, fetchedAt: string}>}
 */
export async function fetchMyAdsViaApi() {
  const tab = await chrome.tabs.create({ url: LBC + '/', active: false });
  try {
    await waitForTabLoad(tab.id);
    await warmup();
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [DASHBOARD_API, PACING],
      func: async (apiUrl, pacing) => {
        const jit = (a) => a[0] + Math.random() * (a[1] - a[0]);
        const jitBackoff = (attempt) => Math.random() * Math.min(pacing.backoffCap, pacing.backoffBase * 2 ** attempt);
        const jwt = localStorage.getItem('luat');
        if (!jwt) throw new Error('luat absent du localStorage — utilisateur non connecté');

        // Decode JWT payload (no signature verification needed).
        const parts = jwt.split('.');
        if (parts.length < 2) throw new Error('JWT malformé');
        const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(b64));
        const userId = payload.account_id;
        if (!userId) throw new Error('account_id absent du JWT');

        const headers = {
          'Authorization': `Bearer ${jwt}`,
          'content-type': 'application/json'
        };

        let allAds = [];
        let offset = 0;
        const limit = 100;
        let total = null;

        let datadomeBlocked = false;
        do {
          const body = JSON.stringify({
            context: 'default',
            filters: { owner: { user_id: userId } },
            limit,
            offset,
            sort_by: 'time',
            sort_order: 'desc',
            include_inactive: true,
            include_draft: true
          });
          // Retry+timeout pattern, mirror of fetchAdsViaTab. Full-jitter backoff on 5xx.
          let res, attempt = 0;
          const maxRetries = pacing.maxRetries;
          while (true) {
            const ac = new AbortController();
            const tid = setTimeout(() => ac.abort(), 15000);
            try {
              res = await fetch(apiUrl, { method: 'POST', headers, body, signal: ac.signal });
              if (res.status < 500 || attempt >= maxRetries) { clearTimeout(tid); break; }
            } catch (e) {
              clearTimeout(tid);
              if (attempt >= maxRetries) throw e;
            }
            clearTimeout(tid);
            await new Promise(r => setTimeout(r, jitBackoff(attempt++)));
          }
          if (res.status === 403) { datadomeBlocked = true; break; }
          if (!res.ok) throw new Error(`dashboard API returned ${res.status}`);
          const data = await res.json();
          if (total === null) total = data.total ?? 0;
          allAds = allAds.concat(data.ads ?? []);
          offset += limit;
          if (offset < total) await new Promise(r => setTimeout(r, jit(pacing.page)));
        } while (offset < total);

        // Pseudo from the owner name on the first ad (consistent across ads).
        const pseudo = allAds[0]?.owner?.name ?? null;
        return { rawAds: allAds, pseudo, datadomeBlocked };
      }
    });
    const listings = (result.rawAds || []).map(normalizeAd);
    return {
      listings,
      pseudo: result.pseudo ?? null,
      fetchedAt: new Date().toISOString(),
      datadomeBlocked: !!result.datadomeBlocked
    };
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

/**
 * Login state derived from the cached listings fetch.
 *
 * The previous strategy (direct fetch from the service worker) was blocked by
 * DataDome's anti-bot challenge — the SW fetch lacks the JS execution context
 * DataDome expects, so even an authenticated user got `loggedIn: false`.
 * `listUserAds()` works because it uses a real tab, which DataDome accepts.
 *
 * @returns {Promise<{loggedIn: boolean, pseudo?: string, stale?: boolean}>}
 */
export async function checkLoginStatus() {
  const { myListings } = await chrome.storage.local.get('myListings');
  if (!myListings?.listings?.length) return { loggedIn: false };
  const ageMs = Date.now() - new Date(myListings.fetchedAt || 0).getTime();
  const stale = ageMs > 7 * 24 * 3600 * 1000;
  return { loggedIn: true, pseudo: myListings.pseudo || null, stale };
}

/**
 * Fetch raw ads from /finder/search for each keyword + the user's existing
 * conversations (so we can flag prospects already contacted). Runs inside a
 * real leboncoin tab because DataDome rejects fetches from
 * `chrome-extension://` origins with a 403 + captcha challenge.
 *
 * @returns {Promise<{adsByKeyword: Object, contactedAdIds: string[]}>}
 */
export async function fetchAdsViaTab(keywords, maxAgeDays = 30, adType = 'demand', apiFilters = {}) {
  const tab = await chrome.tabs.create({ url: LBC + '/', active: false });
  try {
    await waitForTabLoad(tab.id);
    await warmup();
    const adTypes = adType === 'both' ? ['demand', 'offer'] : [adType];
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [keywords, maxAgeDays, adTypes, apiFilters, PACING],
      func: async (kws, maxAge, adTypesEnum, extra, pacing) => {
        // Serialized into the tab context — cannot import from prospect.js.
        // Same public key visible in every browser request to LBC.
        const API_URL = 'https://api.leboncoin.fr/finder/search';
        const API_KEY = 'ba0c2dad52b3ec';
        const jit = (a) => a[0] + Math.random() * (a[1] - a[0]);
        const jitBackoff = (attempt) => Math.random() * Math.min(pacing.backoffCap, pacing.backoffBase * 2 ** attempt);
        let reqCount = 0;
        const maybeLongPause = async () => {
          reqCount++;
          if (reqCount % pacing.longPauseEvery === 0) {
            await new Promise(r => setTimeout(r, jit(pacing.longPause)));
          }
        };
        const ageDays = (iso) => {
          if (!iso) return null;
          const d = new Date(String(iso).replace(' ', 'T'));
          return isNaN(d.getTime()) ? null : (Date.now() - d.getTime()) / 86400000;
        };

        // 1) Existing conversations — one global call. The Bearer JWT lives in
        //    localStorage.luat, the userId is in cookie lbc_user_id. The same
        //    request from a chrome-extension:// origin returns 401 (no token),
        //    that's why this whole function runs inside the lbc tab.
        let contactedAdIds = [];
        try {
          const jwt = localStorage.getItem('luat');
          const userIdCookie = document.cookie.split(';').map(s => s.trim())
            .find(s => s.startsWith('lbc_user_id='));
          const userId = userIdCookie ? decodeURIComponent(userIdCookie.split('=')[1]) : null;
          if (jwt && userId) {
            const cRes = await fetch(`https://api.leboncoin.fr/messaging/proxy/api/v1/hal/${userId}/conversations?presenceStatus=true`, {
              headers: { authorization: `Bearer ${jwt}`, accept: 'application/hal+json' },
              credentials: 'include'
            });
            if (cRes.ok) {
              const cData = await cRes.json();
              const convs = cData?._embedded?.conversations || [];
              contactedAdIds = convs.map(c => String(c.itemId || '')).filter(Boolean);
            }
          }
        } catch { /* non-fatal — just won't tag */ }

        const adsByKeyword = {};
        let datadomeBlocked = false;
        for (let i = 0; i < kws.length; i++) {
          const kw = kws[i];
          const items = [];
          let offset = 0;
          for (let page = 0; page < 10; page++) {
            await chrome.storage.local.set({
              prospectScanProgress: {
                kwIndex: i + 1,
                kwTotal: kws.length,
                kw,
                page: page + 1,
                pageMax: 10,
                found: items.length,
                at: Date.now()
              }
            });
            let data;
            try {
              // Build dynamic filters from per-profile config. Mirror of
              // prospect.buildSearchPayload — kept inline because executeScript
              // serializes this function and cannot reference outer modules.
              const filters = { enums: { ad_type: adTypesEnum }, keywords: { text: kw } };
              if (extra.priceMin != null || extra.priceMax != null) {
                const price = {};
                if (extra.priceMin != null) price.min = Number(extra.priceMin);
                if (extra.priceMax != null) price.max = Number(extra.priceMax);
                filters.ranges = { price };
              }
              if (Array.isArray(extra.departments) && extra.departments.length) {
                filters.location = { departments: extra.departments };
              }
              if (extra.shippableOnly) {
                filters.location = { ...(filters.location || {}), shippable: true };
              }
              const body = {
                // Always time-desc : pagination bails on age cutoff. Display
                // sort is applied post-fetch in sortEntries().
                sort_by: 'time', sort_order: 'desc',
                limit: 100, limit_alu: 0, offset,
                disable_total: true, extend: true,
                listing_source: offset === 0 ? 'direct-search' : 'pagination',
                filters
              };
              if (extra.ownerType && extra.ownerType !== 'all') {
                body.owner_type = extra.ownerType;
              }
              // Retry on 5xx / network errors / timeout. DataDome 403 and 4xx
              // are permanent — no point retrying. Full-jitter backoff.
              // Timeout per attempt: 15s (AbortController). Without this,
              // hung connections would block the whole keyword loop.
              let res, attempt = 0;
              const maxRetries = pacing.maxRetries;
              while (true) {
                const ac = new AbortController();
                const tid = setTimeout(() => ac.abort(), 15000);
                try {
                  res = await fetch(API_URL, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', 'api_key': API_KEY },
                    credentials: 'include',
                    body: JSON.stringify(body),
                    signal: ac.signal
                  });
                  if (res.status < 500 || attempt >= maxRetries) { clearTimeout(tid); break; }
                } catch {
                  if (attempt >= maxRetries) { res = null; clearTimeout(tid); break; }
                }
                clearTimeout(tid);
                await new Promise(r => setTimeout(r, jitBackoff(attempt++)));
              }
              if (!res) break;
              // 403 = DataDome captcha. The tab itself has bypassed it once
              // (page loaded OK) but a fetch later in the session can still
              // be challenged. Surface this — silent breaks left users
              // wondering why scans returned 0 results.
              if (res.status === 403) {
                datadomeBlocked = true;
                break;
              }
              if (!res.ok) break;
              data = await res.json();
              await maybeLongPause();
            } catch { break; }
            const ads = data?.ads ?? [];
            if (!ads.length) break;
            items.push(...ads);
            const oldest = ageDays(ads[ads.length - 1]?.first_publication_date);
            if (oldest !== null && oldest > maxAge) break;
            offset += 100;
            if (offset >= (data.total ?? 0)) break;
            await new Promise(r => setTimeout(r, jit(pacing.page)));
          }
          adsByKeyword[kw] = items;
          if (datadomeBlocked) break;
          if (i < kws.length - 1) {
            await new Promise(r => setTimeout(r, jit(pacing.keyword)));
          }
        }
        await chrome.storage.local.remove('prospectScanProgress');
        return { adsByKeyword, contactedAdIds, datadomeBlocked };
      }
    });
    return result;
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

/**
 * Fetch the user's inbox conversations from leboncoin's messaging API.
 *
 * Must run via a real leboncoin tab: the Bearer JWT lives in localStorage.luat
 * and the userId is in cookie lbc_user_id — both unavailable from the SW
 * origin. The tab is opened in the background and closed after the fetch.
 *
 * Conversation shape (real API fields, verified 2026-05):
 *   conversationId, itemId, subject, partnerName,
 *   lastMessagePreview, lastMessageDate, unseenCounter
 *
 * @returns {Promise<{conversations: object[], at: number}>}
 */
export async function fetchInboxViaTab() {
  const tab = await chrome.tabs.create({ url: LBC + '/', active: false });
  try {
    await waitForTabLoad(tab.id);
    await warmup();
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [PACING],
      func: async (pacing) => {
        const jit = (a) => a[0] + Math.random() * (a[1] - a[0]);
        const jitBackoff = (attempt) => Math.random() * Math.min(pacing.backoffCap, pacing.backoffBase * 2 ** attempt);
        const jwt = localStorage.getItem('luat');
        const userIdCookie = document.cookie.split(';').map(s => s.trim())
          .find(s => s.startsWith('lbc_user_id='));
        const userId = userIdCookie ? decodeURIComponent(userIdCookie.split('=')[1]) : null;
        if (!jwt || !userId) throw new Error('Not authenticated — luat or lbc_user_id missing');

        const BASE = 'https://api.leboncoin.fr';
        const headers = { authorization: `Bearer ${jwt}`, accept: 'application/hal+json' };
        const MAX_PAGES = 50;

        let nextUrl = `${BASE}/messaging/proxy/api/v1/hal/${userId}/conversations?presenceStatus=true`;
        const allConversations = [];
        let pages = 0;
        let datadomeBlocked = false;

        while (nextUrl && pages < MAX_PAGES) {
          // Retry+timeout, mirror of fetchAdsViaTab. Full-jitter backoff.
          let r, attempt = 0;
          const maxRetries = pacing.maxRetries;
          while (true) {
            const ac = new AbortController();
            const tid = setTimeout(() => ac.abort(), 15000);
            try {
              r = await fetch(nextUrl, { headers, credentials: 'include', signal: ac.signal });
              if (r.status < 500 || attempt >= maxRetries) { clearTimeout(tid); break; }
            } catch (e) {
              clearTimeout(tid);
              if (attempt >= maxRetries) throw e;
            }
            clearTimeout(tid);
            await new Promise(res => setTimeout(res, jitBackoff(attempt++)));
          }
          if (r.status === 403) { datadomeBlocked = true; break; }
          if (!r.ok) throw new Error(`Inbox API returned ${r.status}`);
          const d = await r.json();
          allConversations.push(...(d?._embedded?.conversations || []));
          pages++;
          if (pages % pacing.longPauseEvery === 0) {
            await new Promise(r => setTimeout(r, jit(pacing.longPause)));
          }
          // _links.next is null or absent on the last page
          const rawNext = d?._links?.next?.href ?? null;
          if (!rawNext) break;
          // Prefix relative paths (e.g. /messaging/proxy/...?continuationToken=...)
          nextUrl = rawNext.startsWith('http') ? rawNext : BASE + rawNext;
          if (pages < MAX_PAGES) await new Promise(r => setTimeout(r, jit(pacing.page)));
        }

        return { conversations: allConversations, datadomeBlocked };
      }
    });
    return {
      conversations: result?.conversations || [],
      at: Date.now(),
      datadomeBlocked: !!result?.datadomeBlocked
    };
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

/**
 * GET /api/adfinder/v1/classified/{id} via an LBC tab. Returns the raw JSON
 * (caller normalises via my-ads.normalizeClassifiedAd) or a sentinel:
 *  - `{ raw }`              ok
 *  - `{ datadomeBlocked }`  403
 *  - `{ notFound }`         404/410 (ad deleted)
 *  - `{ error: string }`    other transport/parse failures
 */
export async function fetchAdDetailViaTab(adId) {
  if (!adId) throw new Error('missing adId');
  const tab = await chrome.tabs.create({ url: LBC + '/', active: false });
  try {
    await waitForTabLoad(tab.id);
    await warmup();
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [String(adId), PACING],
      func: async (id, pacing) => {
        const jitBackoff = (attempt) => Math.random() * Math.min(pacing.backoffCap, pacing.backoffBase * 2 ** attempt);
        const url = `https://api.leboncoin.fr/api/adfinder/v1/classified/${id}`;
        let r, attempt = 0;
        const maxRetries = pacing.maxRetries;
        while (true) {
          const ac = new AbortController();
          const tid = setTimeout(() => ac.abort(), 15000);
          try {
            // api_key obligatoire sur /classified/{id} : sans header → 403 DataDome
            // systematique. Validé en live le 2026-05-14 sur 6 annonces réelles.
            r = await fetch(url, {
              credentials: 'include',
              headers: { 'api_key': 'ba0c2dad52b3ec' },
              signal: ac.signal
            });
            if (r.status < 500 || attempt >= maxRetries) { clearTimeout(tid); break; }
          } catch (e) {
            clearTimeout(tid);
            if (attempt >= maxRetries) return { error: String(e?.message || e) };
          }
          clearTimeout(tid);
          await new Promise(res => setTimeout(res, jitBackoff(attempt++)));
        }
        if (r.status === 403) return { datadomeBlocked: true };
        if (r.status === 404 || r.status === 410) return { notFound: true };
        if (!r.ok) return { error: `HTTP ${r.status}` };
        try {
          return { raw: await r.json() };
        } catch (e) {
          return { error: String(e?.message || e) };
        }
      }
    });
    return result || { error: 'no result' };
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

/**
 * Aggregate user-card data via the LBC web client endpoints (4 GET/POST in parallel).
 *
 * Replaces the previous mobile-only `/api/user-card/v2/{id}/infos` attempt.
 * Validated live le 2026-05-15 sur compte test : les 4 endpoints répondent 200
 * SANS aucun header custom (le header `api_key` cassait le CORS preflight et
 * causait "Failed to fetch" — piège majeur).
 *
 * Renvoie `{ userData, proData: null }` (shape compatible avec
 * my-ads.normalizeUserCard) ou sentinel global `{ datadomeBlocked }` si TOUS
 * les fetches échouent en 403. Fail partiel = champs concernés laissés null.
 */
export async function fetchUserCardViaTab(userId) {
  if (!userId) throw new Error('missing userId');
  const tab = await chrome.tabs.create({ url: LBC + '/', active: false });
  try {
    await waitForTabLoad(tab.id);
    await warmup();
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      args: [String(userId), PACING],
      func: async (uid, pacing) => {
        const jit = (a) => a[0] + Math.random() * (a[1] - a[0]);
        const jitBackoff = (attempt) => Math.random() * Math.min(pacing.backoffCap, pacing.backoffBase * 2 ** attempt);
        // PAS de header api_key — il casse CORS preflight sur ces endpoints.
        const fetchOnce = async (url, init = {}) => {
          let r, attempt = 0;
          const maxRetries = pacing.maxRetries;
          while (true) {
            const ac = new AbortController();
            const tid = setTimeout(() => ac.abort(), 15000);
            try {
              r = await fetch(url, { credentials: 'include', ...init, signal: ac.signal });
              if (r.status < 500 || attempt >= maxRetries) { clearTimeout(tid); break; }
            } catch (e) {
              clearTimeout(tid);
              if (attempt >= maxRetries) return { error: String(e?.message || e) };
            }
            clearTimeout(tid);
            await new Promise(res => setTimeout(res, jitBackoff(attempt++)));
          }
          if (r.status === 403) return { datadomeBlocked: true };
          if (r.status === 404 || r.status === 410) return { notFound: true };
          if (!r.ok) return { error: `HTTP ${r.status}` };
          try { return { raw: await r.json() }; }
          catch (e) { return { error: String(e?.message || e) }; }
        };

        // Sequential, not Promise.all: 4 simultaneous requests per prospect,
        // repeated across prospects, is what triggers the DataDome captcha.
        const acct = await fetchOnce(`https://api.leboncoin.fr/api/users/v1/users/${uid}/account-type`);
        await new Promise(r => setTimeout(r, jit(pacing.card)));
        const ownerList = await fetchOnce(`https://api.leboncoin.fr/api/adfinder/v2/owner_listing`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ filters: { owner: { user_id: uid } }, limit: 1, offset: 0 })
        });
        await new Promise(r => setTimeout(r, jit(pacing.card)));
        const followers = await fetchOnce(`https://api.leboncoin.fr/api/followme/v1/followers-number/${uid}`);
        await new Promise(r => setTimeout(r, jit(pacing.card)));
        const pic = await fetchOnce(`https://api.leboncoin.fr/api/profile-picture/v1/users/${uid}/picture`);

        const partial403 = [acct, ownerList, followers, pic].filter(s => s.datadomeBlocked).length;
        // Tous bloqués → propagate au caller pour notif user.
        if (partial403 === 4) return { datadomeBlocked: true };

        const rawType = acct.raw?.accountType ?? null;
        const accountType = rawType
          ? (rawType.startsWith('pro') ? 'pro' : 'private')
          : null;

        // Web client n'expose pas feedback/reply/presence/badges/name/registered_at.
        // Champs concernés laissés null — le normalizer est défensif.
        const userData = {
          user_id: uid,
          name: null,
          registered_at: null,
          location: null,
          account_type: accountType,
          // `total` = toutes annonces, `total_active` (publiques) → web.adsActive.
          // `?? null` (pas `?? 0`) pour distinguer "endpoint KO" de "vraiment 0".
          total_ads: ownerList.raw?.total ?? null,
          description: null,
          profile_picture: pic.raw ? { extra_large_url: pic.raw.extra_large_url ?? pic.raw.large_url ?? null } : null,
          feedback: null,
          reply: null,
          presence: null,
          badges: [],
          _web_extras: {
            followers: followers.raw?.count ?? null,
            raw_account_type: rawType,
            ads_total: ownerList.raw?.total ?? null,
            ads_active: ownerList.raw?.total_active ?? null,
            picture_default: pic.raw?.default ?? null,
            // Compteur 1-3 si certains endpoints bloqués (4 = sentinel global).
            // Signal diagnostic — caller peut console.warn sans notif aggressive.
            partial403
          }
        };
        return { userData, proData: null };
      }
    });
    return result || { error: 'no result' };
  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

/**
 * Open leboncoin's /reply/{adId} form pre-filled with `message` and bring the
 * tab to the foreground so the user can review and click "Envoyer".
 *
 * We do NOT auto-submit — the user always validates the message themselves.
 */
export async function openReplyForm(adId, message) {
  if (!adId) throw new Error('missing adId');
  const tab = await chrome.tabs.create({ url: `${LBC}/reply/${adId}`, active: true });
  // Wait for the form to render, then inject the message.
  await waitForTabLoad(tab.id);
  await waitForSelector(tab.id, 'textarea[name="body"], textarea#body', 8000).catch(() => {});
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [message],
    func: (msg) => {
      const ta = document.querySelector('textarea[name="body"], textarea#body');
      if (!ta) return;
      // React-controlled textarea : use the native setter then dispatch input
      // event so React picks up the new value.
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, msg);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new Event('change', { bubbles: true }));
      ta.focus();
    }
  });
  return tab.id;
}

// Was: navigate to /annonce/{id}/editer then DOM-scrape the form.
// Now: single GET to /api/adfinder/v1/classified/{id}. Same shape returned,
// but avoids the full page load + breaks if LBC redesigns /editer DOM.
async function scrapeEditPage(tabId, adId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [String(adId), PACING],
    func: async (id, pacing) => {
      const jitBackoff = (attempt) => Math.random() * Math.min(pacing.backoffCap, pacing.backoffBase * 2 ** attempt);
      const url = `https://api.leboncoin.fr/api/adfinder/v1/classified/${id}`;
      let r, attempt = 0;
      const maxRetries = pacing.maxRetries;
      while (true) {
        const ac = new AbortController();
        const tid = setTimeout(() => ac.abort(), 15000);
        try {
          // api_key obligatoire (cf. fetchAdDetailViaTab).
          r = await fetch(url, {
            credentials: 'include',
            headers: { 'api_key': 'ba0c2dad52b3ec' },
            signal: ac.signal
          });
          if (r.status < 500 || attempt >= maxRetries) { clearTimeout(tid); break; }
        } catch (e) {
          clearTimeout(tid);
          if (attempt >= maxRetries) return { error: String(e?.message || e) };
        }
        clearTimeout(tid);
        await new Promise(res => setTimeout(res, jitBackoff(attempt++)));
      }
      if (r.status === 403) return { error: 'datadome blocked' };
      if (r.status === 404 || r.status === 410) return { error: 'ad not found (deleted)' };
      if (!r.ok) return { error: `HTTP ${r.status}` };
      let raw;
      try { raw = await r.json(); }
      catch (e) { return { error: String(e?.message || e) }; }
      return {
        subject: raw.subject || '',
        body: raw.body || '',
        price: raw.price_cents != null ? String(raw.price_cents / 100) : '',
        // Repost wizard's location autocomplete expects "City zipcode".
        location: `${raw.location?.city || ''} ${raw.location?.zipcode || ''}`.trim(),
        phoneHidden: !raw.has_phone,
        photos: Array.isArray(raw.images?.urls_large) ? raw.images.urls_large : []
      };
    }
  });
  if (result?.error) throw new Error(`fetch ad ${adId} failed: ${result.error}`);
  return { adId, ...result };
}

async function deleteListing(tabId, adId) {
  await navigate(tabId, LISTINGS_URL);
  await waitForSelector(tabId, 'li[data-qa-id="ad_item_container"]');

  await chrome.scripting.executeScript({
    target: { tabId },
    args: [adId],
    func: (id) => {
      const cards = [...document.querySelectorAll('li[data-qa-id="ad_item_container"]')];
      const card = cards.find(c =>
        c.querySelector('a[href*="/ad/"]')?.getAttribute('href')?.endsWith('/' + id)
      );
      if (!card) throw new Error('listing card not found: ' + id);
      const del = [...card.querySelectorAll('a[title="Supprimer"]')]
        .find(a => a.offsetParent !== null);
      if (!del) throw new Error('delete link not visible on card ' + id);
      del.click();
    }
  });

  await waitForUrl(tabId, /\/compte\/mes-annonces\/suppression/);
  await waitForSelector(tabId, 'button[data-qa-id="button-delete-confirm"]');

  await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      document.querySelector('button[data-qa-id="button-delete-confirm"]').click();
    }
  });

  // Confirmation page shows "demande de suppression a bien été prise en compte"
  await waitForText(tabId, 'a bien été prise en compte', 10000);
}

// catSlug → famille parente cliquable dans le sélecteur de catégories. Relevé sur le formulaire de dépôt
// le 2026-12-09 (tests/fixtures/deposit-categories.json) : le slug d'URL d'une annonce est son libellé
// sans accents ni ponctuation ("Accessoires & Bagagerie" → accessoires_bagagerie).
export function categoryParentFamily(slug) {
  const map = {
    ventes_immobilieres: 'Immobilier', locations: 'Immobilier', colocations: 'Immobilier', bureaux_commerces: 'Immobilier',
    voitures: 'Véhicules', motos: 'Véhicules', caravaning: 'Véhicules', utilitaires: 'Véhicules', nautisme: 'Véhicules', equipement_auto: 'Véhicules', equipement_moto: 'Véhicules', equipement_caravaning: 'Véhicules', equipement_nautisme: 'Véhicules',
    tracteurs: 'Matériel professionnel', materiel_agricole: 'Matériel professionnel', btp_chantier_gros_oeuvre: 'Matériel professionnel', poids_lourds: 'Matériel professionnel', manutention_levage: 'Matériel professionnel', equipements_industriels: 'Matériel professionnel', equipements_pour_restaurants_hotels: 'Matériel professionnel', equipements_fournitures_de_bureau: 'Matériel professionnel', equipements_pour_commerces_marches: 'Matériel professionnel', materiel_medical: 'Matériel professionnel',
    ordinateurs: 'Électronique', accessoires_informatique: 'Électronique', tablettes_liseuses: 'Électronique', photo_audio_video: 'Électronique', telephones_objets_connectes: 'Électronique', accessoires_telephone_objets_connectes: 'Électronique', consoles: 'Électronique', jeux_video: 'Électronique',
    ameublement: 'Maison & Jardin', papeterie_fournitures_scolaires: 'Maison & Jardin', electromenager: 'Maison & Jardin', arts_de_la_table: 'Maison & Jardin', decoration: 'Maison & Jardin', linge_de_maison: 'Maison & Jardin', bricolage: 'Maison & Jardin', jardin_plantes: 'Maison & Jardin',
    equipement_bebe: 'Famille', mobilier_enfant: 'Famille', vetements_bebe: 'Famille',
    vetements: 'Mode', chaussures: 'Mode', accessoires_bagagerie: 'Mode', montres_bijoux: 'Mode',
    antiquites: 'Loisirs', collection: 'Loisirs', cd_musique: 'Loisirs', dvd_films: 'Loisirs', instruments_de_musique: 'Loisirs', livres: 'Loisirs', modelisme: 'Loisirs', vins_gastronomie: 'Loisirs', jeux_jouets: 'Loisirs', loisirs_creatifs: 'Loisirs', sport_plein_air: 'Loisirs', velos: 'Loisirs', equipements_velos: 'Loisirs',
    animaux: 'Animaux', accessoires_animaux: 'Animaux', animaux_perdus: 'Animaux',
    locations_saisonnieres: 'Locations de vacances',
    offres_d_emploi: 'Emploi',
    artistes_musiciens: 'Services', baby_sitting: 'Services', billetterie: 'Services', covoiturage: 'Services', cours_particuliers: 'Services', entraide_entre_voisins: 'Services', evenements: 'Services', services_a_la_personne: 'Services', services_aux_animaux: 'Services', services_de_demenagement: 'Services', services_de_reparations_electroniques: 'Services', services_de_jardinerie_bricolage: 'Services', services_evenementiels: 'Services', autres_services: 'Services',
    autres: 'Divers',
  };
  return map[slug] || null;
}

// Runs inside the LBC tab (executeScript serializes it): keep it self-contained.
// The last match is the subcategory: families come first, and "Animaux" is both.
export function clickCategoryBySlug(slug) {
  const slugOf = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const buttons = [...document.querySelectorAll('button')];
  const btn = buttons.filter(b => slugOf(b.textContent) === slug).pop();
  if (btn) { btn.click(); return { ok: true }; }
  return { ok: false, available: buttons.map(b => b.textContent?.trim()).filter(Boolean) };
}

// Runs inside the LBC tab, self-contained. A suggestion holds two spans, family then subcategory:
// compare the subcategory alone, or "accessoires_animaux" would end with "animaux".
export function pickSuggestedCategory(slug) {
  const slugOf = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  for (const radio of document.querySelectorAll('input[type="radio"]')) {
    const container = radio.closest('label') || radio.parentElement;
    const texts = [...container.querySelectorAll('*')]
      .filter(e => !e.children.length && e.textContent.trim()).map(e => e.textContent);
    const sub = texts[texts.length - 1];
    if (slugOf(sub) === slug) { radio.click(); return { matched: true, label: texts.join(' > ') }; }
  }
  return { matched: false };
}

// Cliquer un bouton via predicate (closure), 3 tentatives avec backoff exponentiel
async function clickWithRetry(tabId, predicate, { label = 'button' } = {}) {
  const delays = [0, 500, 1000, 2000];
  for (let attempt = 0; attempt < 3; attempt++) {
    if (delays[attempt]) await sleep(delays[attempt]);
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId }, func: predicate
    });
    if (result) return;
  }
  throw new Error(`clickWithRetry: "${label}" introuvable après 3 tentatives`);
}

// Exported for its test: the slug passed to the page functions is where issue #1 lived.
export async function chooseCategory(tabId, catSlug) {
  // Tenter les radios de catégories suggérées
  await waitForSelector(tabId, 'input[type="radio"]', 8000).catch(() => {});
  const [{ result: radioPick }] = await chrome.scripting.executeScript({
    target: { tabId }, args: [catSlug], func: pickSuggestedCategory
  });

  if (radioPick.matched) {
    await log(`    [wizard] step 1: category matched via radio "${radioPick.label}"`);
  } else {
    // Fallback manuel : sélecteur de famille → sous-catégorie
    await log(`    [wizard] step 1: no radio match for "${catSlug}", fallback manual`);
    const family = categoryParentFamily(catSlug);
    if (!family) throw new Error(`[wizard] step 1: famille parente inconnue pour catSlug="${catSlug}"`);

    // Cliquer "Choisissez"
    await clickWithRetry(tabId, () => {
      const btn = [...document.querySelectorAll('button')]
        .find(b => (b.textContent || '').trim() === 'Choisissez');
      if (btn) { btn.click(); return true; }
      return false;
    }, { label: 'Choisissez' });
    await sleep(1000);

    // Cliquer la famille parente (avec args, incompatible avec clickWithRetry — retry manuel)
    let familyClicked = false;
    for (let attempt = 0; attempt < 3 && !familyClicked; attempt++) {
      if (attempt > 0) await sleep(attempt * 500);
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId }, args: [family],
        func: (fam) => {
          const btn = [...document.querySelectorAll('button')]
            .find(b => (b.textContent || '').trim() === fam);
          if (btn) { btn.click(); return true; }
          return false;
        }
      });
      familyClicked = result;
    }
    if (!familyClicked) throw new Error(`[wizard] step 1: famille "${family}" introuvable dans la liste`);
    await sleep(1000);

    const [{ result: subCatResult }] = await chrome.scripting.executeScript({
      target: { tabId }, args: [catSlug], func: clickCategoryBySlug
    });
    if (!subCatResult.ok) {
      throw new Error(`[wizard] step 1: sous-catégorie "${catSlug}" introuvable. Disponibles: ${subCatResult.available?.join(' | ')}`);
    }
    await log(`    [wizard] step 1: category selected via fallback family="${family}" sub="${catSlug}"`);
  }
}

async function repostListing(tabId, data) {
  // ── Étape 0 : Reset — LBC garde l'état du wizard entre sessions ──────────
  await navigate(tabId, DEPOSIT_URL);
  await log('    [wizard] step 0: reset wizard state');

  // Retourner au step 1 si on atterrit en plein milieu d'un draft persistant
  let onStep1 = false;
  for (let back = 0; back < 8; back++) {
    const [{ result: heading }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const h2 = document.querySelector('h2');
        return h2?.textContent?.trim() || null;
      }
    });
    if (heading && heading.match(/Commen[çc]ons par l['’]essentiel/i)) {
      onStep1 = true;
      break;
    }
    // Essayer "Retour" en priorité, puis "Quitter"
    const [{ result: clicked }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const btn = [...document.querySelectorAll('button')]
          .find(b => /^retour$/i.test((b.textContent || '').trim()));
        if (btn) { btn.click(); return 'retour'; }
        const quit = [...document.querySelectorAll('button')]
          .find(b => /^quitter$/i.test((b.textContent || '').trim()));
        if (quit) { quit.click(); return 'quitter'; }
        return null;
      }
    });
    if (!clicked) break;
    // Accepter un éventuel dialog de confirmation quand on clique "Quitter"
    if (clicked === 'quitter') {
      await sleep(600);
      await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const confirmBtn = [...document.querySelectorAll('button')]
            .find(b => /confirmer|quitter|oui/i.test((b.textContent || '').trim()));
          if (confirmBtn) confirmBtn.click();
        }
      });
      await navigate(tabId, DEPOSIT_URL);
    }
    await sleep(600);
  }

  if (!onStep1) {
    // Vérification finale — si toujours pas step 1 après les tentatives de retour
    const [{ result: h2Final }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => document.querySelector('h2')?.textContent?.trim() || null
    });
    if (!h2Final || !h2Final.match(/Commen[çc]ons par l['’]essentiel/i)) {
      throw new Error(`[wizard] step 0: impossible de revenir au step 1. Heading actuel: "${h2Final}"`);
    }
  }
  await log('    [wizard] step 0: on step 1 OK');

  // ── Étape 1 : Titre + catégorie ──────────────────────────────────────────
  await waitForSelector(tabId, 'input[name="subject"]', 15000);
  await log('    [wizard] step 1: subject + category');

  await fillField(tabId, 'input[name="subject"]', data.subject);
  await sleep(1500); // LBC re-render lent après le fill

  await chooseCategory(tabId, data.catSlug);
  await sleep(800);

  // ── Étape 2 : Photos (pas de Continuer entre catégorie et photos) ─────────
  // Le step photos s'affiche directement après le clic catégorie, sans Continuer intermédiaire.
  await waitForSelector(tabId, 'input[type="file"]', 15000);
  await log(`    [wizard] step 2: file input found, uploading ${data.photos.length} photo(s)`);
  await uploadPhotos(tabId, data.photos);
  await sleep(2000); // preview rendering
  await clickContinue(tabId);
  await log('    [wizard] step 2: photos uploaded, continued');

  // ── Étape 3 : "Dites-nous en plus" (attributs catégorie, optionnel) ───────
  // Après Continuer photos, on atterrit soit sur le step description, soit sur un
  // step d'attributs spécifiques à la catégorie. On détecte en attendant l'un ou l'autre.
  let onAttributes = false;
  const t3 = Date.now();
  while (Date.now() - t3 < 10000) {
    const [{ result: step3State }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const body = document.querySelector('textarea[name="body"]');
        const h2 = document.querySelector('h2');
        const heading = h2?.textContent?.trim() || '';
        return {
          hasBody: !!body,
          headingIncludesDites: heading.toLowerCase().includes('dites-nous en plus'),
        };
      }
    });
    if (step3State.hasBody) break; // Pas d'étape attributs, aller directement à description
    if (step3State.headingIncludesDites) { onAttributes = true; break; }
    await sleep(400);
  }

  if (onAttributes) {
    await log('    [wizard] step 3: attributs requis détectés');
    // Traiter tous les dropdowns visibles. Ceux obligatoires (label avec *) reçoivent
    // un défaut safe : "État" → "Bon état", "Produit" → "Autre". Les optionnels sont skippés.
    const [{ result: dropdowns }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const btns = [...document.querySelectorAll('button[aria-label="Ouvrir la liste"]')];
        return btns.map(btn => {
          const container = btn.closest('div, fieldset, section') || btn.parentElement;
          const labelEl = container?.querySelector('label') || container?.previousElementSibling;
          const labelText = labelEl?.textContent?.trim() || '';
          const required = labelText.includes('*');
          return { required, labelText };
        });
      }
    });

    const openButtons = dropdowns;
    for (let i = 0; i < openButtons.length; i++) {
      const { required, labelText } = openButtons[i];
      if (!required) continue; // skip optionnel

      let defaultOption = null;
      if (/[ée]tat/i.test(labelText)) defaultOption = 'Bon état';
      else if (/produit/i.test(labelText)) defaultOption = 'Autre';
      else throw new Error(`[wizard] step 3: attribut obligatoire sans défaut applicable: "${labelText}"`);

      // Ouvrir le i-ème dropdown
      await chrome.scripting.executeScript({
        target: { tabId }, args: [i],
        func: (idx) => {
          const btns = [...document.querySelectorAll('button[aria-label="Ouvrir la liste"]')];
          if (btns[idx]) btns[idx].click();
        }
      });
      await sleep(700);

      const [{ result: optionClicked }] = await chrome.scripting.executeScript({
        target: { tabId }, args: [defaultOption],
        func: (opt) => {
          const option = [...document.querySelectorAll('[role="option"], li button')]
            .find(el => (el.textContent || '').trim() === opt);
          if (option) { option.click(); return true; }
          return false;
        }
      });
      if (!optionClicked) throw new Error(`[wizard] step 3: option "${defaultOption}" introuvable pour "${labelText}"`);
      await sleep(500);
      await log(`    [wizard] step 3: "${labelText}" → "${defaultOption}"`);
    }

    await clickContinue(tabId);
    await log('    [wizard] step 3: attributs remplis, continued');
    await waitForSelector(tabId, 'textarea[name="body"]', 10000);
  }

  // ── Étape 4 : Description ─────────────────────────────────────────────────
  await waitForSelector(tabId, 'textarea[name="body"]', 10000);
  await log('    [wizard] step 4: description');
  await fillField(tabId, 'textarea[name="body"]', data.body);
  await sleep(500);
  await clickContinue(tabId);
  await log('    [wizard] step 4: description filled, continued');

  // ── Étape 5 : Prix ────────────────────────────────────────────────────────
  // Le champ est renommé price_cents (valeur en centimes). Les annonces gratuites
  // utilisent la checkbox donation car LBC refuse 0 dans price_cents.
  await waitForSelector(tabId, 'input[name="price_cents"], input[name="donation"]', 10000);
  await log('    [wizard] step 5: prix');
  const price = data.price;
  if (price === 0 || price === '0' || !price) {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const cb = document.querySelector('input[name="donation"]');
        if (cb && !cb.checked) cb.click();
      }
    });
  } else {
    await fillField(tabId, 'input[name="price_cents"]', String(parseInt(price) * 100));
  }
  await sleep(500);
  await clickContinue(tabId);
  await log('    [wizard] step 5: prix filled, continued');

  // ── Étape 6 : Location ────────────────────────────────────────────────────
  // LBC bloque silencieusement si on ne clique pas une suggestion de l'autocomplete.
  // `data.location` est "Lyon 69002" (city+zipcode via API classified). On enlève
  // d'éventuelles parens héritées d'anciens caches DOM-scrapés avant de taper.
  await waitForSelector(tabId, 'input[name="location"]', 10000);
  const normalizedLocation = (data.location || '').replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
  await log(`    [wizard] step 6: location "${data.location}" → "${normalizedLocation}"`);
  await fillField(tabId, 'input[name="location"]', normalizedLocation);
  await sleep(2500); // suggestions apparaissent (LBC re-render lent)
  const [{ result: locClicked }] = await chrome.scripting.executeScript({
    target: { tabId }, args: [data.location],
    func: (loc) => {
      // Matcher une entrée de format "Lyon (69002)" depuis la saisie "Lyon 69002"
      const normalized = (loc || '').trim().replace(/\s+/g, ' ').toLowerCase();
      const zipMatch = normalized.match(/(\d{5})/);
      const items = [...document.querySelectorAll('[role="option"], li button')]
        .filter(el => el.offsetParent !== null);
      // Préférer un match zipcode exact (plus fiable que le nom de ville)
      const byZip = zipMatch ? items.find(el => (el.textContent || '').includes(zipMatch[1])) : null;
      const byText = items.find(el => (el.textContent || '').toLowerCase().includes(normalized));
      const target = byZip || byText;
      if (!target) return false;
      target.click();
      return true;
    }
  });
  if (!locClicked) throw new Error(`[wizard] step 6: suggestion de location introuvable pour "${data.location}"`);
  await sleep(1500);
  // Vérif que le clic suggestion a bien validé la location (le champ doit avoir
  // un format "<Ville> (<zipcode>)" auto-rempli par LBC après le clic).
  const [{ result: locFinal }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => document.querySelector('input[name="location"]')?.value || ''
  });
  await log(`    [wizard] step 6: location after click = "${locFinal}"`);
  await clickContinue(tabId);
  await log('    [wizard] step 6: location filled, continued');

  // ── Étape intermédiaire : steps optionnels (Coordonnées, Livraison, …) ───
  // LBC insère parfois 1-2 étapes intermédiaires entre location et /options
  // (préférences de contact, mode de livraison) avec champs déjà préremplis.
  // On clique "Continuer" jusqu'à atteindre /options, max 5 tentatives.
  for (let extra = 0; extra < 5; extra++) {
    const t = await chrome.tabs.get(tabId);
    if (/\/options/.test(t.url || '')) break;
    await sleep(1500);
    const [{ result: clicked }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const btn = [...document.querySelectorAll('button')]
          .find(b => /^continuer$/i.test((b.textContent || '').trim()) && !b.disabled);
        if (btn) { btn.click(); return true; }
        return false;
      }
    });
    await log(`    [wizard] step 6.${extra + 1}: clicked=${clicked}`);
    if (!clicked) break;
  }

  // ── Étape 7 : Options (boost) → Confirmation ─────────────────────────────
  await waitForUrl(tabId, /\/options/, 20000);
  await sleep(800);
  // LBC affiche "Déposer sans booster" en création, "Corriger sans booster" après
  // une modification d'annonce refusée. On matche les deux.
  await clickWithRetry(tabId, () => {
    const btn = [...document.querySelectorAll('button')]
      .find(b => /(d[ée]poser|corriger)\s+sans\s+booster/i.test(b.textContent || ''));
    if (btn) { btn.click(); return true; }
    return false;
  }, { label: 'Sans booster' });

  await waitForUrl(tabId, /\/confirmation/, 20000);
  // LBC redirige parfois directement sans afficher le texte de confirmation standard
  await waitForText(tabId, 'bien reçu votre annonce', 15000).catch(() => {
    return waitForText(tabId, 'Déposer une annonce', 5000).catch(() => {});
  });
  await log('    [wizard] step 7: confirmation OK');
}

async function uploadPhotos(tabId, photoUrls) {
  if (!photoUrls?.length) return;
  const payload = [];
  for (const url of photoUrls) {
    if (payload.length) await sleep(jitter(PACING.photo[0], PACING.photo[1]));
    let resp;
    try {
      resp = await fetch(url);
    } catch (e) {
      throw new Error(`photo fetch threw (network/CORS/CSP): ${e.message} — url=${url}`);
    }
    if (!resp.ok) throw new Error(`photo fetch failed (${resp.status}): ${url}`);
    const buf = new Uint8Array(await resp.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
    payload.push({ b64: btoa(bin), type: resp.headers.get('content-type') || 'image/jpeg' });
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    args: [payload],
    func: (items) => {
      const decode = (it, i) => {
        const bin = atob(it.b64);
        const buf = new Uint8Array(bin.length);
        for (let j = 0; j < bin.length; j++) buf[j] = bin.charCodeAt(j);
        const ext = (it.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
        return new File([buf], `photo-${i + 1}.${ext}`, { type: it.type });
      };
      const inputs = [...document.querySelectorAll('input[type="file"]')];
      if (inputs.length === 0) throw new Error('Aucun input[type=file] sur la page photos');
      // Cas A : un seul input multiple → LBC range les photos par ordre (cover, vues, …).
      // Cas B : plusieurs inputs single → une photo par input dans l'ordre (futur-proof).
      if (inputs.length === 1 && inputs[0].multiple !== false) {
        const dt = new DataTransfer();
        items.forEach((it, i) => dt.items.add(decode(it, i)));
        inputs[0].files = dt.files;
        inputs[0].dispatchEvent(new Event('change', { bubbles: true }));
      } else {
        items.forEach((it, i) => {
          if (i >= inputs.length) return;
          const dt = new DataTransfer();
          dt.items.add(decode(it, i));
          inputs[i].files = dt.files;
          inputs[i].dispatchEvent(new Event('change', { bubbles: true }));
        });
      }
    }
  });
}

async function navigate(tabId, url) {
  await chrome.tabs.update(tabId, { url });
  await waitForTabLoad(tabId);
}

function waitForTabLoad(tabId, timeoutMs = 20000) {
  return new Promise(async (resolve, reject) => {
    // Tab might already be loaded by the time we attach the listener.
    try {
      const t = await chrome.tabs.get(tabId);
      if (t.status === 'complete') {
        setTimeout(resolve, 800);
        return;
      }
    } catch { /* tab gone */ }
    const t0 = Date.now();
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        clearInterval(timer);
        setTimeout(resolve, 800);
      }
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setInterval(() => {
      if (Date.now() - t0 > timeoutMs) {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        clearInterval(timer);
        reject(new Error('tab load timeout'));
      }
    }, 500);
  });
}

async function waitForSelector(tabId, selector, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId }, args: [selector],
      func: (sel) => !!document.querySelector(sel)
    });
    if (result) return;
    // Local DOM poll, not an LBC network call — no DataDome pacing needed.
    await sleep(250);
  }
  throw new Error('selector timeout: ' + selector);
}

async function waitForText(tabId, text, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId }, args: [text],
      func: (t) => document.body.textContent.includes(t)
    });
    if (result) return;
    // Local DOM poll, not an LBC network call — no DataDome pacing needed.
    await sleep(300);
  }
  throw new Error('text timeout: ' + text);
}

async function waitForUrl(tabId, regex, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const t = await chrome.tabs.get(tabId);
    if (regex.test(t.url || '')) {
      await sleep(800);
      return;
    }
    // Local DOM poll, not an LBC network call — no DataDome pacing needed.
    await sleep(250);
  }
  throw new Error('url timeout: ' + regex);
}

async function fillField(tabId, selector, value) {
  await chrome.scripting.executeScript({
    target: { tabId }, args: [selector, value],
    func: (sel, val) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error('field not found: ' + sel);
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      // Vider d'abord : LBC concatène la valeur existante avec le nouveau fill si on ne remet pas à '' avant
      setter.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
}

async function clickContinue(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const btn = [...document.querySelectorAll('button')]
        .find(b => /^continuer$/i.test((b.textContent || '').trim()));
      if (!btn) throw new Error('Continuer button not found');
      btn.click();
    }
  });
}

async function log(message) {
  const ts = new Date().toISOString();
  const { log: existing = [] } = await chrome.storage.local.get('log');
  await chrome.storage.local.set({ log: [...existing, { ts, message }].slice(-200) });
  console.log('[lbc-bumper]', ts, message);
}

// Ad data is kept in storage.local.pendingReposts[adId] from before the delete until
// the repost succeeds: if the repost fails, the ad is gone from leboncoin and this
// is the only copy left. Photos are only URLs to leboncoin's CDN, which may stop
// serving them once the ad is deleted. The popup backup export includes this entry.
export async function deleteThenRepost(adId, data, { remove, repost }) {
  await setPendingRepost(adId, data);
  await remove();
  try {
    await repost();
  } catch (err) {
    await log(`  ⚠ repost échoué, données de l'annonce ${adId} conservées dans chrome.storage.local.pendingReposts["${adId}"]`).catch(() => {});
    throw err;
  }
  // The ad is live: a storage error here must not count it as failed.
  await log('  reposted (in moderation).').catch(() => {});
  await setPendingRepost(adId, undefined).catch((err) => console.warn('[lbc-bumper] pendingReposts not cleared', err));
}

async function setPendingRepost(adId, data) {
  const { pendingReposts = {} } = await chrome.storage.local.get('pendingReposts');
  if (data) pendingReposts[adId] = data;
  else delete pendingReposts[adId];
  await chrome.storage.local.set({ pendingReposts });
}
