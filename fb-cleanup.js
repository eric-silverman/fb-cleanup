// ==UserScript==
// @name         Facebook Cleanup (swipe to keep / remove)
// @namespace    eric-silverman
// @version      4.3
// @description  Review Facebook friends, groups, pages and more (and Venmo friends) one card at a time, then remove the ones you swiped left on.
// @match        https://www.facebook.com/*
// @match        https://account.venmo.com/*
// @match        https://api.venmo.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==
/*
 * Facebook Cleanup — swipe-style review + bulk removal, one Facebook section at a time.
 * Started from matsyui/Facebook-Scripts auto-unfriend.md; nothing is removed until you've
 * reviewed and explicitly confirmed.
 *
 * SECTIONS (the panel's dropdown switches between them; "Open … page" takes you there)
 *   Friends ............ facebook.com/me/friends ............................ Unfriend
 *   Groups ............. facebook.com/groups/joins ........................... Leave group
 *   Pages & follows .... Activity Log → Pages ................................ Unlike
 *   Reactions .......... Activity Log → Comments and reactions ............... Unlike
 *   Comments ........... Activity Log → Comments and reactions ............... Delete
 *   Event RSVPs ........ Activity Log → Events → Your event responses ........ Remove me from guest list
 *   Activity Log (any)  Activity Log, any category (posts, photos, tags…) ... Move to trash, else Remove tag / Unlike / Delete / Hide from profile
 *   Received requests .. facebook.com/friends/requests ....................... Delete (never Confirm)
 *   Sent requests ...... facebook.com/friends/requests (opens "View sent requests") .. Cancel request
 *   Venmo friends ...... account.venmo.com (any page) ......................... Unfriend (profile ⋯ menu)
 *     Venmo's site has no friends list, so "Load all" hops to api.venmo.com to read it and comes back.
 *     With the console method, paste the script again on each of those two pages; Tampermonkey does it for you.
 *
 * TWO WAYS TO RUN IT
 *   A) Console (one-off): open the Facebook page for the section you want (above),
 *      press Cmd+Option+J (Mac) / Ctrl+Shift+J (Windows), paste this file, Enter.
 *   B) Tampermonkey (no pasting): create a new Tampermonkey script, paste this file over
 *      the template, save. A "Clean up …" button appears bottom-right on supported pages.
 *   Facebook must be set to English (the script matches button and menu labels).
 *
 * FLOW (same for every section)
 *   1. "Load all": auto-scrolls until the list stops growing.
 *   2. "Swipe review": one card per item you haven't decided on yet.
 *        → / swipe right / ✓  keep         ← / swipe left / ✕  remove
 *        ↓ / swipe down       skip         Z or Backspace      undo
 *        O                    open in new tab                  Esc  back to list
 *   3. List view: filter by Keep / Remove / To review; keyboard ↑↓ move, K keep,
 *      U remove, X clear, O open.
 *   4. (Recommended) "Export CSV" for a record. "Import CSV" restores decisions later.
 *   5. Click the red button, then click again to confirm. "Stop" works any time.
 *   Decisions are saved per section in this browser.
 *
 * NOTE: This is automated clicking on facebook.com, which is against Facebook's terms
 * and can trigger a temporary "action blocked" limit. Delays are randomized, runs pause
 * between batches, and the run stops itself on a block warning (and on repeated failures if
 * "Continue on failures" is unticked).
 */
(() => {
'use strict';

// =====================================================================================
// Shared helpers for reading Facebook URLs
// =====================================================================================
const RESERVED = new Set([
  'friends', 'groups', 'pages', 'photo', 'photos', 'watch', 'events', 'marketplace',
  'hashtag', 'stories', 'reel', 'reels', 'share', 'help', 'settings', 'notifications',
  'messages', 'gaming', 'bookmarks', 'saved', 'memories', 'me', 'search', 'login', 'privacy',
]);

const toUrl = (href) => { try { return new URL(href, location.origin); } catch { return null; } };
const isFb = (u) => u && /(^|\.)facebook\.com$/.test(u.hostname);

// A person's or Page's profile link → stable key + clean URL.
function profileFromHref(href) {
  const u = toUrl(href);
  if (!isFb(u)) return null;
  if (u.pathname === '/profile.php') {
    const id = u.searchParams.get('id');
    return id ? { key: 'id:' + id, url: `https://www.facebook.com/profile.php?id=${id}` } : null;
  }
  const seg = u.pathname.split('/').filter(Boolean)[0];
  if (!seg || seg.includes('.php') || RESERVED.has(seg.toLowerCase())) return null;
  return { key: 'u:' + seg.toLowerCase(), url: `https://www.facebook.com/${seg}` };
}

// A group link → stable key + clean URL.
function groupFromHref(href) {
  const u = toUrl(href);
  if (!isFb(u)) return null;
  const m = u.pathname.match(/^\/groups\/([^/]+)/);
  if (!m || ['feed', 'joins', 'discover', 'create', 'notifications', 'search'].includes(m[1].toLowerCase())) return null;
  return { key: 'g:' + m[1].toLowerCase(), url: `https://www.facebook.com/groups/${m[1]}` };
}

// Activity Log entry link (the "View, …" link) → stable key + URL.
function activityFromHref(href) {
  const u = toUrl(href);
  if (!isFb(u)) return null;
  return { key: 'al:' + u.pathname.replace(/\/$/, '') + u.search, url: u.href };
}

// An event link → stable key + URL.
function eventFromHref(href) {
  const u = toUrl(href);
  const m = u && isFb(u) && u.pathname.match(/^\/events\/(\d+)/);
  return m ? { key: 'e:' + m[1], url: `https://www.facebook.com/events/${m[1]}` } : null;
}

// "a day ago", "19 weeks ago", "5 years ago" → days
function agoDays(s) {
  const m = (s || '').match(/\b(a|an|\d+)\s+(minute|hour|day|week|month|year)s?\s+ago/i);
  if (!m) return undefined;
  const n = /^an?$/i.test(m[1]) ? 1 : +m[1];
  return n * { minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30, year: 365 }[m[2].toLowerCase()];
}

// For cards where several buttons belong to one item: climb until the ancestor contains a link
// whose text is exactly the item's name.
function cardWithNamedLink(btn, name) {
  let c = btn;
  for (let i = 0; i < 12 && c.parentElement; i++) {
    c = c.parentElement;
    if ([...c.querySelectorAll('a[href]')].some((a) => a.textContent.trim() === name)) return c;
  }
  return null;
}

const avatarIn = (card) => {
  const svgImg = card.querySelector('image');
  return (svgImg && (svgImg.getAttribute('xlink:href') || svgImg.getAttribute('href')))
    || card.querySelector('img')?.src || '';
};
// The photo inside a link to this person's own profile. Cards also show tiny mutual-friend photos, and the
// main photo can sit a few levels above the name, so search upward until the next person's button appears.
function personAvatar(btn, key, anchorSel) {
  const own = (el) => [...el.querySelectorAll('a[href]')]
    .filter((a) => profileFromHref(a.getAttribute('href'))?.key === key).map(avatarIn).find(Boolean);
  let c = btn;
  for (let i = 0; i < 15 && c.parentElement && c.parentElement !== document.body; i++) {
    const labels = new Set([...c.parentElement.querySelectorAll(anchorSel)].map((b) => b.getAttribute('aria-label')));
    if (labels.size > 1) break;
    c = c.parentElement;
    const hit = own(c);
    if (hit) return hit;
  }
  return '';
}
const textLines = (card) => (card.innerText || '').split('\n').map((s) => s.trim()).filter(Boolean);
const mutualIn = (card) => {
  const m = (card.innerText || '').match(/(\d[\d,]*)\s+mutual friends?/i);
  return m ? parseInt(m[1].replace(/,/g, ''), 10) : 0;
};
const mutualText = (n) => (n ? `${n} mutual friend${n === 1 ? '' : 's'}` : 'No mutual friends');

// ---------- Activity Log (shared by several sections) ----------
const DATE_RE = /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}$|^(Today|Yesterday)$/;
const TIME_RE = /^\d{1,2}:\d{2}\s?[AP]M$/i;
const AUDIENCE = new Set(['Public', 'Only me', 'Friends', 'Friends of friends', 'Custom', 'Public group', 'Private group', 'View']);

// Pull the useful parts out of one Activity Log entry.
function activityParts(anchor, card) {
  const sentenceFull = (anchor.getAttribute('aria-label') || '').replace(/^More options for /, '').trim();
  const links = [...card.querySelectorAll('a[href]')].map((a) => ({
    text: a.textContent.trim(), aria: a.getAttribute('aria-label') || '', href: a.getAttribute('href') }));
  const view = links.find((l) => /^View,/.test(l.aria));
  const actor = links[0] && links[0].text;               // usually you
  const sentence = actor && sentenceFull.startsWith(actor + ' ') ? sentenceFull.slice(actor.length + 1) : sentenceFull;
  const lines = textLines(card);
  // The date header sits on the day's container; climb a little to find it.
  let date = lines.find((l) => DATE_RE.test(l)) || '';
  for (let p = card.parentElement, i = 0; !date && p && i < 6; p = p.parentElement, i++) {
    const first = (p.innerText || '').split('\n')[0].trim();
    if (DATE_RE.test(first)) date = first;
  }
  const linkTexts = new Set(links.map((l) => l.text).filter(Boolean));
  const excerpt = lines.filter((l) => !DATE_RE.test(l) && !TIME_RE.test(l) && !AUDIENCE.has(l) && l !== sentenceFull
    && !linkTexts.has(l) && !(actor && l.startsWith(actor + ' ')))
    .join(' ').slice(0, 160);
  const time = lines.find((l) => TIME_RE.test(l)) || '';
  return { sentence, sentenceFull, links, view, actor, date, time, excerpt, avatar: avatarIn(card) };
}

// What an Activity Log row is showing: its links, images and text. Links and images tell apart
// entries whose text is identical (e.g. several "watched a video." on one day).
const entrySig = (card) => [...card.querySelectorAll('a[href], img, image')]
  .map((e) => e.getAttribute('href') || e.getAttribute('src') || e.getAttribute('xlink:href') || '')
  .join('|') + '|' + (card.innerText || '');

// Returned by remove() when an entry's menu has nothing we can use. Expected for some entries,
// so the run loop doesn't treat it like a breakage.
const NO_OPTION = 'No remove option in its menu';

// `actions` (optional) replaces menu/confirm with a preference-ordered list of
// [menu pattern, confirm pattern, what it did, stays?] entries. `stays` = the entry remains in the
// Activity Log afterwards (e.g. Hide from profile), so don't wait for it to disappear.
function activitySection({ id, label, one, many, verb, past, ck, accept, menu, confirm, actions, read, keyFromUrl, round, sorts }) {
  return {
    label, one, many, verb, past, round: !!round,
    stream: true,                      // offers "Keep loading" (remove all, loading more as it goes)
    pageUrl: `https://www.facebook.com/me/allactivity/${ck ? `?category_key=${ck}` : ''}`,
    matches: (u) => /\/allactivity\/?$/.test(u.pathname) && (!ck || u.searchParams.get('category_key') === ck),
    storeKey: `fbCleanup.${id}.v1`,
    anchor: '[role="main"] [role="button"][aria-label^="More options for "]',
    skipAnchor: accept ? (b) => !accept((b.getAttribute('aria-label') || '').replace(/^More options for /, '')) : null,
    keyFromUrl: keyFromUrl || activityFromHref,
    read(anchor, card) {
      const p = activityParts(anchor, card);
      return read ? read(p) : (() => {
        const v = p.view && activityFromHref(p.view.href);
        if (v) return { key: v.key, url: v.url, name: p.sentence, avatar: p.avatar, line1: p.date, line2: p.excerpt };
        // Entries for deleted/unavailable content have no "View" link; identify them by their text + timestamp.
        if (!p.sentenceFull) return null;
        const other = p.links.find((l, i) => i > 0 && profileFromHref(l.href));
        return { key: `al:txt:${p.sentenceFull}|${p.date}|${p.time}`, url: other ? profileFromHref(other.href).url : '',
          name: p.sentence, avatar: p.avatar, line1: [p.date, p.time].filter(Boolean).join(' '), line2: p.excerpt || '(content no longer available)' };
      })();
    },
    sorts: sorts || [['page', 'Newest first'], ['page-rev', 'Oldest first'], ['name', 'A–Z']],
    async remove(hit, ui) {
      const before = entrySig(hit.card);
      await ui.open(hit);
      const m = await ui.menuItem(actions ? actions.map((a) => a[0]) : menu);
      if (!m) return actions ? NO_OPTION : `"${verb}" option not found in menu`;
      const act = actions && actions.find((a) => a[0] === m);
      const r = await ui.confirmIfAsked(act ? act[1] : confirm);
      if (r !== true) return r;
      // Facebook drops a removed entry from the list, but may reuse its elements for the next entry,
      // so "removed" means the button is gone OR its row now shows something else.
      if (!act?.[3] && !await ui.waitFor(() => ui.gone(hit.btn) || !document.contains(hit.card) || entrySig(hit.card) !== before || null, 4000)) {
        return 'Still on the page afterwards';
      }
      return act ? { did: act[2] } : true;
    },
  };
}

// =====================================================================================
// SECTIONS — one add-on per Facebook section. Each says where it works, how to find
// and read items, and how to remove one. Everything else is shared.
// =====================================================================================
const SECTIONS = {
  friends: {
    label: 'Friends', one: 'friend', many: 'friends', verb: 'Unfriend', past: 'unfriended',
    pageUrl: 'https://www.facebook.com/me/friends',
    matches: (u) => /^\/[^/]+\/friends(_all)?\/?$/.test(u.pathname)
      || (u.pathname === '/profile.php' && /^friends/.test(u.searchParams.get('sk') || '')),
    storeKey: 'fbFriendReview.v1',      // same key as the friends-only version, so old decisions carry over
    // Each card has a "…" button labelled "More options for <Name>"; older layouts had a "Friends" button.
    anchor: '[role="button"][aria-label^="More options for "], div[aria-label="Friends"]',
    skipAnchor: (b) => /^More options for friends list$/i.test(b.getAttribute('aria-label') || ''),
    keyFromUrl: profileFromHref,
    round: true,
    read(anchor, card) {
      const links = card.querySelectorAll('a[href]');
      if (!links.length || links.length > 15) return null;
      let hit = null, name = '';
      for (const a of links) {
        const p = profileFromHref(a.getAttribute('href'));
        if (!p) continue;
        if (!hit) hit = p;
        const t = a.textContent.trim();
        if (!name && t && p.key === hit.key && !/mutual/i.test(t)) name = t;
      }
      if (!hit) return null;
      const label = (anchor.getAttribute('aria-label') || '').replace(/^More options for /, '').trim();
      if (label && label !== 'Friends') name = label;
      const m = (card.innerText || '').match(/(\d[\d,]*)\s+mutual friends?/i);
      const mutual = m ? parseInt(m[1].replace(/,/g, ''), 10) : 0;
      const info = textLines(card).filter((s) => s !== name && s !== 'Friends' && !/mutual/i.test(s)).slice(0, 2).join(' · ');
      return {
        key: hit.key, url: hit.url, name: name || hit.url, avatar: avatarIn(card), num: mutual,
        line1: mutual ? `${mutual} mutual friend${mutual === 1 ? '' : 's'}` : 'No mutual friends', line2: info,
      };
    },
    sorts: [['num-asc', 'Fewest mutual first'], ['num-desc', 'Most mutual first'], ['name', 'Name A–Z']],
    async remove(hit, ui) {
      await ui.open(hit);
      if (!await ui.menuItem(/^\s*unfriend/i)) return 'Unfriend option not found in menu';
      return ui.confirm(/^confirm$/i);
    },
  },

  // Your groups page: each group card has a "More" (…) button whose menu ends with "Leave group".
  groups: {
    label: 'Groups', one: 'group', many: 'groups', verb: 'Leave', past: 'left',
    pageUrl: 'https://www.facebook.com/groups/joins/',
    matches: (u) => /^\/groups\/joins\/?$/.test(u.pathname),
    storeKey: 'fbCleanup.groups.v1',
    anchor: '[role="main"] [role="button"][aria-label="More"]',
    keyFromUrl: groupFromHref,
    read(anchor, card) {
      if (/Requested to join/i.test(card.innerText || '')) return null;      // pending join requests
      const links = [...card.querySelectorAll('a[href]')];
      const g = links.map((a) => groupFromHref(a.getAttribute('href'))).find(Boolean);
      if (!g || links.length > 8) return null;
      const name = links.map((a) => a.textContent.trim()).find((t) => t && t !== 'View group') || g.url;
      const lines = textLines(card);
      const vi = lines.findIndex((l) => /^You last visited$/i.test(l));
      const ago = vi >= 0 ? lines[vi + 1] : (lines.find((l) => /\bago$/.test(l)) || '');
      return { key: g.key, url: g.url, name, avatar: avatarIn(card), num: agoDays(ago),
        line1: ago ? `Last visited ${ago}` : 'Last visit unknown', line2: '' };
    },
    sorts: [['num-desc', 'Least recently visited first'], ['num-asc', 'Most recently visited first'], ['name', 'Name A–Z']],
    async remove(hit, ui) {
      await ui.open(hit);
      if (!await ui.menuItem(/^\s*leave group\s*$/i)) return 'Leave group option not found in menu';
      return ui.confirmIfAsked(/^leave( group)?$/i);
    },
  },

  // Activity Log → Pages: every Page (and person) you like/follow, each with an "Unlike" action.
  pages: activitySection({
    id: 'pages', label: 'Pages & follows', one: 'page', many: 'pages', verb: 'Unlike', past: 'unliked',
    ck: 'YOURACTIVITYPAGESSCHEMA', round: true,
    menu: /^\s*(unlike|unfollow)\s*$/i, confirm: /^(unlike|unfollow|confirm)$/i,
    keyFromUrl: (href) => { const p = profileFromHref(href); return p && { key: 'p:' + p.key, url: p.url }; },
    read(p) {
      const target = p.links.find((l, i) => i > 0 && l.text && !/^View,/.test(l.aria));
      const prof = target && profileFromHref(target.href);
      if (!prof) return null;
      return { key: 'p:' + prof.key, url: prof.url, name: target.text.replace(/\s*Verified account$/, ''),
        avatar: p.avatar, line1: p.date ? `Liked ${p.date}` : '', line2: '' };
    },
    sorts: [['page', 'Most recently liked first'], ['page-rev', 'Oldest likes first'], ['name', 'Name A–Z']],
  }),

  // Activity Log → Comments and reactions, split into two sections by what the entry says.
  reactions: activitySection({
    id: 'reactions', label: 'Reactions', one: 'reaction', many: 'reactions', verb: 'Unlike', past: 'unliked',
    ck: 'YOURACTIVITYCOMMENTSANDREACTIONSSCHEMA',
    accept: (s) => /\b(liked|likes|reacted to)\b/i.test(s),
    menu: /^\s*(unlike|remove reaction)\s*$/i, confirm: /^(unlike|remove|confirm)$/i,
  }),
  comments: activitySection({
    id: 'comments', label: 'Comments', one: 'comment', many: 'comments', verb: 'Delete', past: 'deleted',
    ck: 'YOURACTIVITYCOMMENTSANDREACTIONSSCHEMA',
    accept: (s) => /\b(commented on|replied to)\b/i.test(s),
    menu: /^\s*delete\s*$/i, confirm: /^(delete|confirm)$/i,
  }),

  // Activity Log → Events → Your event responses.
  events: activitySection({
    id: 'events', label: 'Event RSVPs', one: 'event', many: 'events', verb: 'Remove', past: 'removed',
    ck: 'EVENTRSVPS',
    menu: /^\s*remove me from guest list\s*$/i, confirm: /^(remove|remove me|confirm)$/i,
    keyFromUrl: eventFromHref,
    read(p) {
      const ev = p.links.map((l) => ({ l, e: eventFromHref(l.href) })).find((x) => x.e && x.l.text && !/^View,/.test(x.l.aria));
      if (!ev) return null;
      const kind = /is going to/i.test(p.sentence) ? 'Going' : /interested in/i.test(p.sentence) ? 'Interested'
        : /invited/i.test(p.sentence) ? 'Invited' : '';
      return { key: ev.e.key, url: ev.e.url, name: ev.l.text, avatar: p.avatar,
        line1: [kind, p.date].filter(Boolean).join(' · '), line2: '' };
    },
  }),

  // Any other Activity Log category (posts, photos, tags, searches…). Matches every Activity Log page,
  // so it must stay below the specific sections above (sectionForPage takes the first match).
  // Menus differ by entry type, so actions are tried in order: recoverable first, narrowest next,
  // Delete last (on a post someone else put on your timeline, Delete removes their post).
  // Each action has its own confirm pattern, so a trash confirm can never click "Delete".
  activity: activitySection({
    id: 'activity', label: 'Activity Log (any)', one: 'entry', many: 'entries', verb: 'Remove', past: 'removed',
    actions: [
      [/^\s*move to (trash|recycle bin)/i, /^(move to trash|move|confirm)$/i, 'moved to trash'],
      [/^\s*remove tag\s*$/i, /^(remove|remove tag|ok|confirm)$/i, 'tag removed'],
      [/^\s*(unlike|remove reaction)\s*$/i, /^(unlike|remove|confirm)$/i, 'unliked'],
      [/^\s*remove me from guest list\s*$/i, /^(remove|remove me|confirm)$/i, 'left guest list'],
      [/^\s*delete\s*$/i, /^(delete|confirm)$/i, 'deleted'],
      // Last resort when nothing above is offered (e.g. old profile picture updates).
      [/^\s*hide from (profile|timeline)\s*$/i, /^(hide|confirm)$/i, 'hidden from profile', true],
    ],
  }),

  // Friend requests page. Received requests have "Confirm <name>" / "Delete <name>" buttons
  // (Facebook renders each twice); we only ever click Delete.
  requestsReceived: {
    label: 'Received requests', one: 'request', many: 'requests', verb: 'Delete', past: 'deleted',
    pageUrl: 'https://www.facebook.com/friends/requests',
    matches: (u) => /^\/friends\/requests\/?$/.test(u.pathname),
    storeKey: 'fbCleanup.requestsReceived.v1',
    anchor: '[role="button"][aria-label^="Delete "]',
    skipAnchor: (b) => !!b.closest('[role="dialog"]') || b.textContent.trim() !== 'Delete',
    cardFor: (b) => cardWithNamedLink(b, (b.getAttribute('aria-label') || '').replace(/^Delete /, '')),
    keyFromUrl: profileFromHref, round: true,
    read(anchor, card) {
      const name = (anchor.getAttribute('aria-label') || '').replace(/^Delete /, '');
      const link = [...card.querySelectorAll('a[href]')].find((a) => a.textContent.trim() === name);
      const prof = link && profileFromHref(link.getAttribute('href'));
      if (!prof) return null;
      const mutual = mutualIn(card);
      const age = textLines(card).find((l) => /^\d+[mhdwy]$/.test(l));
      return { key: prof.key, url: prof.url, name, avatar: personAvatar(anchor, prof.key, this.anchor) || avatarIn(card), num: mutual,
        line1: mutualText(mutual), line2: age ? `Sent ${age} ago` : '' };
    },
    sorts: [['num-asc', 'Fewest mutual first'], ['num-desc', 'Most mutual first'], ['name', 'Name A–Z']],
    async remove(hit, ui) {
      await ui.open(hit);
      const r = await ui.confirmIfAsked(/^delete$/i);
      if (r !== true) return r;
      const ok = await ui.waitFor(() => ui.gone(hit.btn) || /request removed/i.test(hit.card.innerText || '') || null, 4000);
      return ok ? true : 'Request still showing after Delete';
    },
  },

  // Sent requests live in a pop-up ("View sent requests"), each with a "Cancel Request <name>" button.
  requestsSent: {
    label: 'Sent requests', one: 'request', many: 'sent requests', verb: 'Cancel', past: 'cancelled',
    pageUrl: 'https://www.facebook.com/friends/requests',
    matches: (u) => /^\/friends\/requests\/?$/.test(u.pathname),
    storeKey: 'fbCleanup.requestsSent.v1',
    anchor: '[role="dialog"] [role="button"][aria-label^="Cancel Request "]',
    cardFor: (b) => cardWithNamedLink(b, (b.getAttribute('aria-label') || '').replace(/^Cancel Request /, '')),
    keyFromUrl: profileFromHref, round: true,
    async prepare(ui) {                     // open the "View sent requests" pop-up if it isn't already
      if (document.querySelector(this.anchor)) return;
      const v = [...document.querySelectorAll('[role="button"]')].find((e) => e.textContent.trim() === 'View sent requests');
      if (v) { v.click(); await ui.waitFor(() => document.querySelector(this.anchor), 6000); }
    },
    read(anchor, card) {
      const name = (anchor.getAttribute('aria-label') || '').replace(/^Cancel Request /, '');
      const link = [...card.querySelectorAll('a[href]')].find((a) => a.textContent.trim() === name);
      const prof = link && profileFromHref(link.getAttribute('href'));
      if (!prof) return null;
      const mutual = mutualIn(card);
      return { key: prof.key, url: prof.url, name, avatar: personAvatar(anchor, prof.key, this.anchor), num: mutual, line1: mutualText(mutual), line2: '' };
    },
    sorts: [['num-asc', 'Fewest mutual first'], ['num-desc', 'Most mutual first'], ['page', 'As listed'], ['name', 'Name A–Z']],
    async remove(hit, ui) {
      await ui.open(hit);
      const r = await ui.confirmIfAsked(/^confirm$/i);
      if (r !== true) return r;
      const ok = await ui.waitFor(() => ui.gone(hit.btn)
        || !/^Cancel Request /i.test(hit.btn.getAttribute('aria-label') || '') || null, 4000);
      return ok ? true : 'Request still showing after Cancel';
    },
  },

  // Venmo: the list comes from api.venmo.com (see venmoApiPage). Each removal loads the friend's profile
  // fresh in a hidden frame (so the panel stays) and clicks ⋯ → Unfriend. No confirm box.
  venmo: {
    site: 'venmo', label: 'Venmo friends', one: 'friend', many: 'friends', verb: 'Unfriend', past: 'unfriended',
    pageUrl: 'https://account.venmo.com/',
    matches: (u) => u.hostname === 'account.venmo.com',
    storeKey: 'venmoCleanup.friends.v1',
    keyFromUrl: venmoFromHref, round: true,
    sorts: [['name', 'Name A–Z'], ['num-asc', 'Oldest account first'], ['num-desc', 'Newest account first']],
    hasData: () => location.hash.startsWith(VENMO_LIST),
    async fetchAll() {
      if (!this.hasData()) {
        let id = '';
        try { const me = await (await fetch('/api/user/profile', { credentials: 'include' })).json(); id = me?.id || me?.data?.id || me?.user?.id || ''; } catch { /* api page finds it */ }
        if (!id) throw new Error("couldn't find your Venmo user ID. Are you logged in?");
        location.href = `https://api.venmo.com/v1/users/${id}/friends?limit=1${VENMO_FETCH}`;
        return null;                       // leaving the page; the list comes back in the address
      }
      const list = JSON.parse(decodeURIComponent(location.hash.slice(VENMO_LIST.length)));
      history.replaceState(history.state, '', location.pathname + location.search);   // take it out of the address
      lsSet(VENMO_SAVED, JSON.stringify(list));   // so a run can resume after Venmo logs you out, without reloading
      return this.fromList(list);
    },
    // The list saved by the last load, if any (Venmo ends sessions every so often during long runs).
    saved() { try { const l = JSON.parse(lsGet(VENMO_SAVED) || 'null'); return l ? this.fromList(l) : null; } catch { return null; } },
    fromList(list) {
      return list.map(([username, name, pic, joined, audience]) => ({
        key: 'v:' + username.toLowerCase(), url: `https://account.venmo.com/u/${username}`, username,
        name: name || username, avatar: /no-image/.test(pic || '') ? '' : pic || '',
        num: joined ? Date.parse(joined) : undefined, line1: '@' + username,
        line2: [joined && `Joined ${joined.slice(0, 4)}`, audience && `${audience} profile`].filter(Boolean).join(' · '),
      }));
    },
    async remove(f, ui) {
      // A fresh load each time: moving between profiles inside the page keeps the last one's friend status,
      // so after one unfriend every later profile showed "Add friend" with no Unfriend option.
      const doc = await venmoOpenProfile(f.username, ui);
      if (typeof doc === 'string') return doc;
      const $ = (sel) => doc.querySelector(sel);
      if (!await ui.waitFor(() => venmoShowsFriends(doc), 15000)) return 'Profile never showed "Friends" (not a friend any more?)';
      let item = null;
      for (let attempt = 0; attempt < 2 && !item; attempt++) {
        await ui.sleep(attempt ? 2000 : 600);
        $('button[aria-label="More options"]')?.click();
        item = await ui.waitFor(() => $('[data-testid="item-Unfriend"]'), 3000);
        if (!item) venmoCloseMenu(doc);
      }
      if (!item) return 'No Unfriend option in the ⋯ menu';
      await ui.sleep(400);                 // let the menu settle before clicking, as on Facebook
      item.click();
      if (!await ui.waitFor(() => !venmoShowsFriends(doc) || null, 6000)) return 'Clicked Unfriend, but Venmo still shows you as friends';
      // Venmo shows no confirmation, so load the profile fresh once more and make sure it stuck.
      const again = await venmoOpenProfile(f.username, ui);
      if (typeof again === 'string') return true;      // couldn't re-check; the click itself did take
      return venmoShowsFriends(again) ? 'Unfriend did not stick: a fresh load still shows "Friends"' : true;
    },
  },
};

// ---------- Venmo friends list ----------
// account.venmo.com can't read api.venmo.com (the browser blocks it), but a page ON api.venmo.com can, with
// your normal login. So the list is read there and carried back in the address after '#' (never sent to
// Venmo's servers). window.name would be tidier, but Safari drops it on the way back.
const VENMO_LIST = '#venmoCleanup:list:', VENMO_FETCH = '#venmoCleanup:fetch', VENMO_SAVED = 'venmoCleanup.list.v1';
// Pause after each profile appears so its friend info can load. Raise it if Venmo is slow for you.
const VENMO_PROFILE_WAIT = 1500;
function venmoFromHref(href) {
  const u = toUrl(href);
  const m = u && /(^|\.)venmo\.com$/.test(u.hostname) && u.pathname.match(/^\/u\/([^/?#]+)/);
  return m ? { key: 'v:' + m[1].toLowerCase(), url: `https://account.venmo.com/u/${m[1]}` } : null;
}
// The "👥 Friends" label under a profile's Pay or Request button: <div class="profile_friendsContainer__…">
// … <svg><title>Friends</title></svg><h6>Friends</h6>. Only the h6 counts; feed items have "Friends" icons too.
const venmoShowsFriends = (doc) => [...doc.querySelectorAll('[class*="profile_friendsContainer"] h6')]
  .some((h) => h.textContent.trim() === 'Friends');
function venmoCloseMenu(doc) {
  const menu = doc.querySelector('[role="menu"]');
  if (!menu) return;
  menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  doc.querySelector('.MuiBackdrop-root, .MuiModal-backdrop')?.click();
}
// Load a profile in a hidden same-site frame and wait until it has drawn. Returns its document, or a reason.
let venmoFrame = null;
async function venmoOpenProfile(username, ui) {
  if (!venmoFrame || !document.contains(venmoFrame)) {
    venmoFrame = document.createElement('iframe');
    venmoFrame.style.cssText = 'position:fixed;left:0;top:0;width:1000px;height:800px;opacity:0;pointer-events:none;z-index:-1;border:0';
    // No allow-top-navigation: a profile page in the frame sometimes navigated the whole tab (seen every
    // few minutes in long runs), which reloaded the page and killed the panel mid-run.
    venmoFrame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
    document.body.appendChild(venmoFrame);
  }
  const loaded = new Promise((res) => venmoFrame.addEventListener('load', res, { once: true }));
  venmoFrame.src = `/u/${encodeURIComponent(username)}?t=${Date.now()}`;
  if (!await Promise.race([loaded.then(() => true), ui.sleep(20000)])) return "Profile didn't load";
  const doc = venmoFrame.contentDocument;
  if (!doc) return "Couldn't read the profile page";
  const onProfile = () => [...doc.querySelectorAll('a[href^="/pay?recipients="]')]
    .some((a) => a.getAttribute('href').slice(16).toLowerCase() === username.toLowerCase());
  // Some accounts (closed, or odd ones with no name) have no web profile: Venmo shows "isn't available".
  const ready = await ui.waitFor(() => (onProfile() && doc.querySelector('button[aria-label="More options"]') && 'ok')
    || (/page you['’]re looking for isn['’]t available/i.test(doc.body?.innerText || '') && 'gone'), 15000);
  if (ready === 'gone') return 'Venmo has no profile page for this account; unfriend it in the app';
  if (!ready) return "Profile didn't load";
  await ui.sleep(VENMO_PROFILE_WAIT);        // let its friend info finish loading
  return doc;
}
async function venmoApiPage() {
  const note = document.createElement('div');
  note.style.cssText = 'position:fixed;top:20px;left:20px;right:20px;padding:16px;background:#3d95ce;color:#fff;font:600 16px system-ui,sans-serif;border-radius:10px;z-index:2147483647';
  note.textContent = 'Venmo Cleanup: loading your friends…';
  document.body.appendChild(note);
  try {
    // Your user ID, from this page's address (…/v1/users/<id>/friends).
    const id = (location.pathname.match(/^\/v1\/users\/(\d+)\/friends/) || [])[1] || '';
    if (!id) throw new Error('open venmo.com, paste the script there and click "Load all friends" to get here.');
    const out = [];
    for (let url = `/v1/users/${id}/friends?limit=50`; url;) {
      const r = await fetch(url, { credentials: 'include' });
      if (!r.ok) {
        const t = await r.text();
        throw new Error(/rate limit/i.test(t) ? 'Venmo says too many requests. Wait 10–15 minutes, then try again.'
          : `Venmo answered ${r.status} while loading friends`);
      }
      const j = await r.json();
      for (const f of j.data || []) out.push([f.username, f.display_name, f.profile_picture_url, f.date_joined, f.audience]);
      url = j.pagination?.next || null;
      note.textContent = `Venmo Cleanup: loading your friends… ${out.length}`;
      if (url) await new Promise((res) => setTimeout(res, 300));
    }
    note.textContent = `Venmo Cleanup: loaded ${out.length} friends. Going back to venmo.com…`;
    location.replace('https://account.venmo.com/' + VENMO_LIST + encodeURIComponent(JSON.stringify(out)));
  } catch (e) {
    note.style.background = '#c62828';
    note.textContent = 'Venmo Cleanup: ' + e.message;
  }
}

// =====================================================================================
// Engine
// =====================================================================================
const SPEEDS = {
  careful: { label: 'Careful (~10s each)', minDelay: 2000, maxDelay: 4500, batchSize: 20, batchPause: 90_000, settle: 400 },
  normal:  { label: 'Normal (~4s each)',  minDelay: 1000, maxDelay: 2000, batchSize: 30, batchPause: 30_000, settle: 250 },
  fast:    { label: 'Fast (~2s each)',    minDelay: 400,  maxDelay: 900,  batchSize: 50, batchPause: 15_000, settle: 150 },
};
const SPEED_KEY = 'fbCleanup.speed';
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };

// Only offer the sections of the site you're on.
const SITE = /(^|\.)venmo\.com$/.test(location.hostname) ? 'venmo' : 'facebook';
const siteSections = () => Object.keys(SECTIONS).filter((id) => (SECTIONS[id].site || 'facebook') === SITE);

function sectionForPage() {
  const u = new URL(location.href);
  return siteSections().find((id) => SECTIONS[id].matches(u)) || null;
}

function startCleanup(sectionId) {
  sectionId = sectionId || sectionForPage() || siteSections()[0];
  const A = SECTIONS[sectionId];
  if (window.__fbCleanup) window.__fbCleanup.destroy();
  if (window.__fbFriendReview) window.__fbFriendReview.destroy();   // older friends-only version

  const CFG = { minDelay: 0, maxDelay: 0, batchSize: 0, batchPause: 0, settle: 0,
    scrollWait: 1000, maxIdleScrolls: 4, maxFailStreak: 3 };
  let speed = SPEEDS[lsGet(SPEED_KEY)] ? lsGet(SPEED_KEY) : 'normal';
  const applySpeed = (s) => { speed = s; const { label, ...v } = SPEEDS[s]; Object.assign(CFG, v); lsSet(SPEED_KEY, s); };
  applySpeed(speed);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = () => CFG.minDelay + Math.random() * (CFG.maxDelay - CFG.minDelay);
  const items = new Map();                 // key -> {key, name, url, avatar, num, line1, line2}
  let decisions = {};                      // key -> 'keep' | 'cut' | 'done' | 'failed'
  try { decisions = JSON.parse(lsGet(A.storeKey) || '{}').decisions || {}; } catch { /* ignore */ }
  const save = () => lsSet(A.storeKey, JSON.stringify({ decisions, savedAt: Date.now() }));
  const onPage = A.matches(new URL(location.href));
  const state = { loading: false, stopLoad: false, running: false, stop: false, ranThisSession: false, keepGoing: true,
    filter: 'review', search: '', sort: A.sorts[0][0], focus: -1, armed: false };
  const VERB = A.verb, verbLc = A.verb.toLowerCase();

  // ---------- reading the page ----------
  const anchors = () => [...document.querySelectorAll(A.anchor)].filter((b) => !(A.skipAnchor && A.skipAnchor(b)));

  // Climb from an item's anchor button to the largest ancestor holding only that one anchor.
  function cardFor(btn) {
    let card = btn;
    for (let i = 0; i < 15; i++) {
      const p = card.parentElement;
      if (!p || p === document.body || p.querySelectorAll(A.anchor).length > 1) break;
      card = p;
    }
    return card;
  }

  function scan() {
    const index = new Map();
    if (A.fetchAll) return index;          // list comes from fetchAll, not the page
    for (const btn of anchors()) {
      const card = A.cardFor ? A.cardFor(btn) : cardFor(btn);
      if (!card) continue;
      const it = A.read(btn, card);
      if (!it) continue;
      // Two entries can share a key. Keep the first, the same one `items` shows, so the card you
      // decided on is the one that gets clicked. A leftover copy is caught by recheckDone next load.
      // (Hidden copies, e.g. the second render of a friend request, never win over a visible one.)
      if (!index.has(it.key) || gone(index.get(it.key).btn)) index.set(it.key, { btn, card });
      if (!items.has(it.key)) items.set(it.key, it);
    }
    return index;
  }

  // Scroll to the bottom so Facebook loads the next batch.
  async function scrollMore() {
    window.scrollTo(0, document.documentElement.scrollHeight);
    // Lists inside pop-ups scroll on their own, so scroll whatever box holds the last item too.
    const lastBtn = anchors().pop();
    for (let el = lastBtn && lastBtn.parentElement; el && el !== document.body; el = el.parentElement) {
      const oy = getComputedStyle(el).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 10) { el.scrollTop = el.scrollHeight; break; }
    }
    await sleep(CFG.scrollWait);
  }

  async function loadAll() {
    if (state.loading || state.running || !onPage) return;
    state.loading = true; state.stopLoad = false; refreshControls();
    if (A.fetchAll) {
      setStatus(`Loading ${A.many}…`);
      let list = null;
      try { list = await A.fetchAll(ui); } catch (e) { log(`Loading failed: ${e.message}`); }
      state.loading = false;
      if (!list) { refreshControls(); return; }      // null: the page is navigating to get the list
      items.clear();
      for (const it of list) items.set(it.key, it);
      recheckDone();
      setStatus(`${items.size} ${A.many} loaded. Click "Swipe review" to start.`);
      refreshControls(); render();
      return;
    }
    if (A.prepare) { setStatus('Getting the page ready…'); try { await A.prepare(ui); } catch (e) { log('Prepare step failed: ' + e.message); } }
    let idle = 0, last = -1;
    while (!state.stopLoad && idle < CFG.maxIdleScrolls) {
      scan();
      if (items.size === last) idle++; else { idle = 0; last = items.size; }
      setStatus(`Loading… ${items.size} ${A.many} found`);
      if (!idle) render();   // grew: keep counts and list current
      await scrollMore();
    }
    scan();
    state.loading = false;
    recheckDone();
    setStatus(`${items.size} ${A.many} loaded${state.stopLoad ? ' (stopped early)' : ''}. Click "Swipe review" to start.`);
    refreshControls(); render();
  }

  // ---------- removal helpers handed to each section's remove() ----------
  async function waitFor(fn, timeout) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(150); }
    return null;
  }
  const pressEscape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
  // Warnings can come as a pop-up or as a small toast (role alert/status). Facebook often uses a
  // curly apostrophe, so match both kinds.
  const NOTICES = '[role="dialog"], [role="alertdialog"], [role="alert"], [role="status"]';
  const blocked = () => [...document.querySelectorAll(NOTICES)]
    .some((d) => /temporarily blocked|try again later|can['’]t use this feature|we limit how often/i.test(d.textContent));
  const MENU_ITEMS = '[role="menuitem"], [role="dialog"] [role="button"], [role="menu"] [role="button"], [role="dialog"] [role="option"], [role="listbox"] [role="option"]';
  const gone = (el) => !document.contains(el) || el.getClientRects().length === 0;
  const DIALOGS = '[role="dialog"], [role="alertdialog"], [role="menu"]';
  const errorShown = () => [...document.querySelectorAll(NOTICES)]
    .some((d) => /something went wrong|couldn['’]t (be )?(completed|processed)|please try again/i.test(d.textContent));

  // Pop-ups that were already open before we clicked (e.g. the Sent requests list). Confirm
  // buttons are only ever looked for in pop-ups that appeared AFTER our click, so we can never
  // hit a button on another item by mistake.
  let preexisting = new Set();
  const isNew = (el) => ![...preexisting].some((d) => d.contains(el));
  const newDialogs = () => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].filter((d) => !preexisting.has(d));

  const findConfirm = (re) => {
    for (const d of newDialogs()) {
      const els = [...d.querySelectorAll('[role="button"], button')].filter((e) => e.getAttribute('role') !== 'menuitem' && !gone(e));
      const hit = els.find((e) => re.test((e.getAttribute('aria-label') || '').trim())) || els.find((e) => re.test(e.textContent.trim()));
      if (hit) return hit;
    }
    return null;
  };

  const ui = {
    sleep, waitFor, pressEscape, gone,
    // Scroll the item's button into view and click it (usually opens a menu).
    async open(hit) {
      preexisting = new Set(document.querySelectorAll(DIALOGS));
      hit.btn.scrollIntoView({ block: 'center' });
      await sleep(CFG.settle);
      hit.btn.click();
    },
    // Click the menu entry (in a newly opened menu) whose text matches. Pass an array of
    // patterns to say which to prefer when several match. Returns the pattern that matched
    // (truthy), or false after closing the menu.
    async menuItem(re, timeout = 3000) {
      const res = [].concat(re);
      const pick = () => {
        const els = [...document.querySelectorAll(MENU_ITEMS)].filter((e) => isNew(e) && !gone(e));
        for (const r of res) {
          // Innermost match only: a wrapper's text can start with an item's label, and clicking
          // the wrapper's centre could hit a different item.
          const hits = els.filter((x) => r.test(x.textContent));
          const e = hits.find((x) => !hits.some((y) => y !== x && x.contains(y)));
          if (e) return { e, r };
        }
        return null;
      };
      let hit = await waitFor(pick, timeout);
      if (!hit) { pressEscape(); return false; }
      // Facebook draws menu items before their actions are wired up; clicking straight away gives
      // "Something went wrong" (seen on Unlike in Activity Log). Let the menu settle, then look again
      // (with several choices it may also still be drawing a preferred one).
      await sleep(CFG.settle + 200); hit = pick() || hit;
      hit.e.click();
      await waitFor(() => gone(hit.e) || null, 1500);  // let the menu close before looking for a confirm box
      return hit.r;
    },
    // A confirmation box is expected: click its button, wait for it to close. Returns true or a reason.
    async confirm(re, timeout = 3000) {
      const btn = await waitFor(() => findConfirm(re), timeout);
      if (!btn) { pressEscape(); return 'Confirm button not found'; }
      btn.click();
      return ui.settled(btn);
    },
    // A confirmation box may or may not appear. If one does, confirm it; otherwise just check for errors.
    async confirmIfAsked(re, timeout = 1800) {
      const btn = await waitFor(() => findConfirm(re), timeout);
      if (btn) { btn.click(); return ui.settled(btn); }
      await sleep(CFG.settle);
      if (blocked()) return 'Facebook showed a limit/block warning';
      if (errorShown()) { pressEscape(); return 'Facebook showed an error'; }
      return true;
    },
    // Wait for an element (a dialog button, a menu…) to disappear, then check for warnings.
    async settled(el) {
      if (!await waitFor(() => gone(el) || null, 6000)) { pressEscape(); return 'Dialog did not close'; }
      await sleep(CFG.settle);
      if (blocked()) return 'Facebook showed a limit/block warning';
      if (errorShown()) { pressEscape(); return 'Facebook showed an error'; }
      return true;
    },
  };

  async function countdown(ms, label) {
    const end = Date.now() + ms;
    while (!state.stop && Date.now() < end) {
      setStatus(`${label} — resuming in ${Math.ceil((end - Date.now()) / 1000)}s`);
      await sleep(1000);
    }
  }

  async function run() {
    // "Keep loading": everything without a decision gets removed, including entries that load later.
    const stream = !!(A.stream && state.stream);
    const claimed = new Set();             // marked Remove by this run, not by the user
    const claimNew = () => {
      let n = 0;
      for (const f of items.values()) if (!decisions[f.key]) { decisions[f.key] = 'cut'; claimed.add(f.key); n++; }
      if (n) { save(); render(); }
      return n;
    };
    if (stream) { scan(); recheckDone(); claimNew(); }
    const tried = new Set();
    // Without "Keep loading", only what was marked when the run started, like a fixed queue.
    const startKeys = stream ? null : new Set([...items.values()].filter((f) => decisions[f.key] === 'cut').map((f) => f.key));
    const left = () => [...items.values()].filter((f) => decisions[f.key] === 'cut' && !tried.has(f.key)
      && (stream || startKeys.has(f.key)));
    if (!left().length && !stream) { log(`Nothing is marked ${VERB}.`); return; }
    state.running = true; state.stop = false; state.ranThisSession = true; refreshControls();
    const pace = SPEEDS[speed].label.split(' (')[0];
    log(stream ? `Starting: ${verbLc} everything not marked Keep, loading more as it goes, at ${pace} speed.`
      : `Starting: ${left().length} to ${verbLc} at ${pace} speed.`);
    let index = scan(), ok = 0, fail = 0, sinceBatch = 0, failStreak = 0, missStreak = 0, idle = 0, seen = items.size;
    let sameFail = 0, lastFail = null;
    const t0 = Date.now();
    for (let i = 0; !state.stop; i++) {
      const queue = left();
      if (!queue.length) {
        if (!stream) break;
        // Out of loaded entries: scroll for more, and stop once nothing new turns up.
        setStatus(`Loading more… ${ok} ${A.past} so far`);
        await scrollMore();
        index = scan();
        claimNew();
        // Anything new loaded counts as progress, even entries already marked Keep or Done.
        if (items.size > seen) { seen = items.size; idle = 0; } else if (++idle >= CFG.maxIdleScrolls) break;
        i--; continue;
      }
      const f = queue[0];
      tried.add(f.key);
      if (blocked()) { log('⚠️ Facebook is showing a limit/block warning. Stopped.'); break; }
      let hit = A.fetchAll ? f : index.get(f.key);
      // Facebook reuses a removed row's elements for the next entry, so a cached button may now
      // belong to a different entry (possibly one marked Keep). Re-read it; rescan if it moved.
      if (!A.fetchAll && (!hit || !document.contains(hit.btn) || A.read(hit.btn, hit.card)?.key !== f.key)) {
        index = scan(); hit = index.get(f.key);
      }
      const eta = i && !stream ? Math.round(((Date.now() - t0) / i) * queue.length / 1000) : null;
      setStatus(`${VERB} ${stream ? `#${i + 1}` : `${i + 1}/${i + queue.length}`}: ${f.name}${eta !== null ? ` · ~${eta >= 60 ? Math.ceil(eta / 60) + ' min' : eta + 's'} left` : ''}`);
      let res;
      try { res = hit ? await A.remove(hit, ui) : 'not found on the page'; } catch (err) { res = 'error: ' + err.message; }
      if (res === true || res?.did) {
        setDecision(f.key, 'done'); ok++; sinceBatch++; failStreak = 0; missStreak = 0; sameFail = 0;
        log(`✓ ${f.name}${res.did ? ` (${res.did})` : ''}`);
      } else {
        setDecision(f.key, 'failed'); fail++; log(`✗ ${f.name}: ${res}`);
        // The same error over and over usually means the site is throttling you (Venmo then shows every
        // profile as "isn't available"), so stop rather than burn through the list. Applies even with
        // "Continue on failures" ticked.
        sameFail = res === lastFail ? sameFail + 1 : 1; lastFail = res;
        if (sameFail >= 5) {
          log(`⚠️ Same error 5 times in a row, so the site is probably limiting you. Stopped. Wait a while (an hour or more), then mark the Failed ones ${VERB} again and rerun at a slower speed.`);
          break;
        }
        // Some entries just have nothing removable, so allow more of those in a row
        // before deciding the page layout has changed.
        if (!state.keepGoing && (res === NO_OPTION ? ++missStreak >= CFG.maxFailStreak * 3 : ++failStreak >= CFG.maxFailStreak)) {
          log(`⚠️ ${res === NO_OPTION ? missStreak : failStreak} failures in a row. Stopped so you can check what's happening.`); break;
        }
      }
      if (blocked()) { log('⚠️ Facebook is showing a limit/block warning. Stopped.'); break; }
      if ((stream || queue.length > 1) && !state.stop) {
        if (sinceBatch >= CFG.batchSize) { sinceBatch = 0; await countdown(CFG.batchPause, 'Batch pause'); }
        else await sleep(jitter());
      }
    }
    // Entries this run marked but never got to go back to undecided, so a later run can't
    // remove them without review.
    let unclaimed = 0;
    for (const k of claimed) if (decisions[k] === 'cut') { delete decisions[k]; unclaimed++; }
    if (unclaimed) save();
    state.running = false;
    setStatus(`${state.stop ? 'Stopped' : 'Finished'}: ${ok} ${A.past}, ${fail} failed.`);
    log(`Done. ${ok} ${A.past}, ${fail} failed.${fail ? ` Failed ones are under "Failed"; mark them ${VERB} again to retry.` : ''}`);
    refreshControls(); render();
  }

  // ---------- UI ----------
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;top:0;right:0;height:100vh;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
  <style>
    :host{all:initial}
    [hidden]{display:none!important}
    *{box-sizing:border-box;font-family:-apple-system,system-ui,Segoe UI,Roboto,sans-serif}
    .panel{width:440px;height:100vh;background:#fff;color:#1c1e21;border-left:1px solid #ddd;box-shadow:-4px 0 16px rgba(0,0,0,.12);display:flex;flex-direction:column;font-size:13px}
    .panel.min{width:auto;height:auto;border-radius:0 0 0 10px}
    .panel.min .body{display:none}
    header{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #eee}
    header b{font-size:14px}
    header select{flex:1}
    button{font:inherit;border:1px solid #ccd0d5;background:#f5f6f7;border-radius:6px;padding:5px 9px;cursor:pointer;color:inherit}
    button:hover{background:#ebedf0}
    button:disabled{opacity:.45;cursor:default}
    button.primary{background:#1877f2;border-color:#1877f2;color:#fff}
    button.danger{background:#e41e3f;border-color:#e41e3f;color:#fff}
    button.armed{background:#8b0000;border-color:#8b0000;color:#fff}
    .body{display:flex;flex-direction:column;flex:1;min-height:0}
    .sec{padding:8px 12px;border-bottom:1px solid #eee;display:flex;flex-wrap:wrap;gap:6px;align-items:center}
    .wrong{background:#fff8e1;color:#5f4b00}
    input,select{font:inherit;padding:5px 8px;border:1px solid #ccd0d5;border-radius:6px;color:inherit;background:#fff}
    #q{flex:1;min-width:120px}
    label.hint{display:inline-flex;align-items:center;gap:4px;font-size:12px;color:#606770;cursor:pointer}
    label.hint input{margin:0}
    .tabs button{padding:4px 8px}
    .tabs button.on{background:#e7f3ff;border-color:#1877f2;color:#1877f2}
    .status{padding:6px 12px;color:#606770;font-size:12px;border-bottom:1px solid #eee}
    .list{flex:1;overflow:auto;outline:none}
    .row{display:flex;align-items:center;gap:10px;padding:7px 12px;border-bottom:1px solid #f2f2f2;cursor:pointer}
    .row.focus{background:#f0f6ff;box-shadow:inset 3px 0 #1877f2}
    .row img,.row .ph{width:36px;height:36px;border-radius:50%;flex:none;background:#e4e6eb;object-fit:cover}
    .row.sq img,.row.sq .ph{border-radius:8px}
    .meta{flex:1;min-width:0}
    .meta a{color:#1c1e21;font-weight:600;text-decoration:none}
    .meta a:hover{text-decoration:underline}
    .sub{color:#65676b;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .acts{display:flex;gap:4px;flex:none}
    .acts button{padding:3px 7px;font-size:12px}
    .row.keep .k{background:#e6f4ea;border-color:#34a853;color:#137333}
    .row.cut .u{background:#fde7ea;border-color:#e41e3f;color:#b3132f}
    .row.cut{background:#fff7f8}
    .row.done{opacity:.5}
    .row.failed .sub{color:#b3132f}
    .badge{font-size:11px;padding:1px 6px;border-radius:10px;background:#eee;margin-left:4px}
    .log{max-height:110px;overflow:auto;padding:6px 12px;font:11px/1.45 ui-monospace,Menlo,monospace;color:#444;background:#fafafa;border-top:1px solid #eee;white-space:pre-wrap}
    .hint{color:#8a8d91;font-size:11px}
    .empty{padding:24px 12px;color:#65676b;text-align:center}
    .swipe{position:fixed;inset:0;background:rgba(15,17,20,.94);display:none;flex-direction:column;align-items:center;justify-content:center;gap:22px;color:#fff;outline:none}
    .swipe.on{display:flex}
    .stop{position:absolute;top:16px;left:20px;right:20px;display:flex;justify-content:space-between;align-items:center;font-size:14px;color:#cfd3d8}
    .stop button{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.25);color:#fff}
    .deck{position:relative;width:340px;height:460px}
    .card{position:absolute;inset:0;background:#fff;color:#1c1e21;border-radius:20px;box-shadow:0 12px 40px rgba(0,0,0,.45);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:28px;text-align:center;user-select:none;touch-action:none;cursor:grab;transition:transform .22s ease,opacity .22s ease}
    .card.back{transform:scale(.94) translateY(16px);opacity:.6;pointer-events:none}
    .card.drag{transition:none;cursor:grabbing}
    .card .big{width:170px;height:170px;border-radius:50%;object-fit:cover;background:#e4e6eb;margin-bottom:20px;pointer-events:none}
    .card.sq .big{border-radius:18px}
    .card h2{margin:0 0 8px;font-size:24px;line-height:1.2}
    .card .mut{font-size:15px;color:#65676b}
    .card .inf{font-size:13px;color:#65676b;margin-top:6px;max-height:3.2em;overflow:hidden}
    .card a.prof{margin-top:18px;font-size:13px;color:#1877f2;text-decoration:none}
    .card a.prof:hover{text-decoration:underline}
    .stamp{position:absolute;top:26px;font-size:28px;font-weight:800;padding:4px 12px;border:4px solid;border-radius:10px;opacity:0;letter-spacing:2px;pointer-events:none}
    .stamp.keep{left:22px;color:#2e7d32;transform:rotate(-14deg)}
    .stamp.cut{right:22px;color:#d32f2f;transform:rotate(14deg)}
    .sbtns{display:flex;gap:20px;align-items:center}
    .sbtns button{width:68px;height:68px;border-radius:50%;font-size:28px;border:none;background:#fff;box-shadow:0 4px 16px rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;padding:0}
    .sbtns button:hover{transform:scale(1.06);background:#fff}
    .sbtns .no{color:#e41e3f}
    .sbtns .yes{color:#2e7d32}
    .sbtns .sm{width:48px;height:48px;font-size:20px;color:#606770}
    .keys{font-size:12px;color:#9aa0a6}
  </style>
  <div class="panel">
    <header>
      <b>Cleanup</b>
      <select id="section" title="Which part of Facebook to clean up"></select>
      <button id="min" title="Minimize">–</button>
      <button id="close" title="Close">×</button>
    </header>
    <div class="body">
      <div class="sec wrong" id="wrong" hidden>
        <span id="wrongText"></span>
        <button id="goPage" class="primary"></button>
      </div>
      <div class="sec">
        <button id="load" class="primary"></button>
        <button id="stopLoad">Stop loading</button>
        <button id="swipeBtn" class="primary">Swipe review</button>
        <span class="hint" id="total"></span>
      </div>
      <div class="sec">
        <input id="q" placeholder="Search names or details…">
        <select id="sort"></select>
      </div>
      <div class="sec tabs" id="tabs"></div>
      <div class="sec">
        <span class="hint">Shown:</span>
        <button id="allKeep">Keep all</button>
        <button id="allCut"></button>
        <button id="allClear">Clear all</button>
        <span class="hint">· ↑↓ K U X O</span>
      </div>
      <div class="status" id="status"></div>
      <div class="list" id="list" tabindex="0"></div>
      <div class="sec">
        <button id="run" class="danger"></button>
        <button id="stop">Stop</button>
        <span style="flex:1"></span>
        <label id="streamWrap" class="hint" title="Remove everything on this page that isn't marked Keep, scrolling to load more as it goes. No review step." hidden><input type="checkbox" id="stream"> Keep loading</label>
        <label class="hint" title="Keep going when an entry fails. Untick to stop after several failures in a row. A Facebook block warning always stops the run."><input type="checkbox" id="keepGoing" checked> Continue on failures</label>
      </div>
      <div class="sec">
        <select id="speed" title="How fast to remove. Faster = higher chance Facebook temporarily blocks the action."></select>
        <span style="flex:1"></span>
        <button id="csv">Export CSV</button>
        <button id="csvIn">Import CSV</button>
        <input type="file" id="csvFile" accept=".csv,text/csv" hidden>
        <button id="reset" title="Forget all saved decisions for this section">Reset</button>
      </div>
      <div class="log" id="log"></div>
    </div>
  </div>
  <div class="swipe" id="swipe" tabindex="0">
    <div class="stop"><span id="sProg"></span><button id="sClose">Back to list (Esc)</button></div>
    <div class="deck" id="deck"></div>
    <div class="sbtns">
      <button class="no" id="sNo">✕</button>
      <button class="sm" id="sUndo" title="Undo (Z)">↶</button>
      <button class="sm" id="sSkip" title="Skip for now (↓)">↓</button>
      <button class="yes" id="sYes" title="Keep (→)">✓</button>
    </div>
    <div class="keys" id="sKeys"></div>
  </div>`;
  document.body.appendChild(host);
  const $ = (id) => root.getElementById(id);
  const listEl = $('list');
  let visible = [];
  const rowEls = new Map();

  // Section-specific labels
  $('load').textContent = `Load all ${A.many}`;
  $('allCut').textContent = `${VERB} all`;
  $('sNo').title = `${VERB} (←)`;
  $('sKeys').textContent = `← ${verbLc} · → keep · ↓ skip · Z undo · O open · Esc back to list`;
  for (const id of siteSections()) {
    const o = document.createElement('option'); o.value = id; o.textContent = SECTIONS[id].label; $('section').appendChild(o);
  }
  $('section').value = sectionId;
  for (const [id, label] of A.sorts) {
    const o = document.createElement('option'); o.value = id; o.textContent = label; $('sort').appendChild(o);
  }
  if (!onPage) {
    $('wrong').hidden = false;
    $('wrongText').textContent = `This isn't your ${A.label} page.`;
    $('goPage').textContent = `Open ${A.label} page`;
    $('goPage').onclick = () => { location.href = A.pageUrl; };
  }

  const setStatus = (t) => { $('status').textContent = t; };
  const log = (t) => {
    const el = $('log');
    el.textContent += `[${new Date().toLocaleTimeString()}] ${t}\n`;
    el.scrollTop = el.scrollHeight;
  };

  const FILTERS = [
    ['all', 'All', () => true],
    ['review', 'To review', (d) => !d],
    ['keep', 'Keep', (d) => d === 'keep'],
    ['cut', VERB, (d) => d === 'cut'],
    ['done', 'Done', (d) => d === 'done'],
    ['failed', 'Failed', (d) => d === 'failed'],
  ];

  function counts() {
    const c = { all: 0, review: 0, keep: 0, cut: 0, done: 0, failed: 0 };
    for (const f of items.values()) { c.all++; const d = decisions[f.key]; if (!d) c.review++; else c[d]++; }
    return c;
  }

  function refreshControls() {
    const c = counts();
    $('tabs').replaceChildren(...FILTERS.map(([id, label]) => {
      const b = document.createElement('button');
      b.className = state.filter === id ? 'on' : '';
      b.textContent = `${label} `;
      const s = document.createElement('span'); s.className = 'badge'; s.textContent = c[id];
      b.appendChild(s);
      b.onclick = () => { state.filter = id; render(); };
      return b;
    }));
    $('total').textContent = items.size ? `${items.size} loaded · ${c.review} left to review` : '';
    const busy = state.loading || state.running;
    $('load').disabled = busy || !onPage;
    $('stopLoad').disabled = !state.loading;
    $('stop').disabled = !state.running;
    $('reset').disabled = busy;
    $('section').disabled = busy;
    $('swipeBtn').disabled = busy || !items.size;
    const run = $('run');
    const stream = !!(A.stream && state.stream);
    $('streamWrap').hidden = !A.stream;
    $('stream').disabled = busy;
    $('keepGoing').disabled = busy;
    run.disabled = busy || (c.cut === 0 && !stream) || !onPage;
    run.className = state.armed ? 'armed' : 'danger';
    run.textContent = stream ? (state.armed ? `Click again to ${verbLc} everything` : `${VERB} all…`)
      : state.armed ? `Click again to ${verbLc} ${c.cut}` : `${VERB} ${c.cut}…`;
  }

  function setDecision(key, d) {
    if (d) decisions[key] = d; else delete decisions[key];
    save();
    const el = rowEls.get(key);
    if (el) el.className = rowClass(key) + (visible[state.focus] === key ? ' focus' : '');
    if (el && d === 'failed') el.querySelector('.sub').textContent = `Failed — mark ${VERB} to retry`;
    refreshControls();
  }

  const rowClass = (key) => 'row' + (A.round ? '' : ' sq') + (decisions[key] ? ' ' + decisions[key] : '');

  function makeRow(f) {
    const row = document.createElement('div');
    row.className = rowClass(f.key);
    let av;
    if (f.avatar) { av = document.createElement('img'); av.src = f.avatar; av.loading = 'lazy'; av.referrerPolicy = 'no-referrer'; }
    else { av = document.createElement('div'); av.className = 'ph'; }
    const meta = document.createElement('div'); meta.className = 'meta';
    const a = document.createElement('a'); a.href = f.url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = f.name;
    a.onclick = (e) => e.stopPropagation();
    const sub = document.createElement('div'); sub.className = 'sub';
    sub.textContent = [f.line1, f.line2].filter(Boolean).join(' · ');
    meta.append(a, sub);
    const acts = document.createElement('div'); acts.className = 'acts';
    const k = document.createElement('button'); k.className = 'k'; k.textContent = 'Keep';
    const u = document.createElement('button'); u.className = 'u'; u.textContent = VERB;
    k.onclick = (e) => { e.stopPropagation(); toggle(f.key, 'keep'); };
    u.onclick = (e) => { e.stopPropagation(); toggle(f.key, 'cut'); };
    acts.append(k, u);
    row.append(av, meta, acts);
    row.onclick = () => { setFocus(visible.indexOf(f.key)); listEl.focus(); };
    return row;
  }

  function toggle(key, d) {
    if (state.running || decisions[key] === 'done') return;
    setDecision(key, decisions[key] === d ? null : d);
    disarm();
  }

  function sortItems(arr) {
    const byName = (a, b) => a.name.localeCompare(b.name);
    const n = (x) => (typeof x.num === 'number' ? x.num : Infinity);
    if (state.sort === 'name') return arr.sort(byName);
    if (state.sort === 'num-desc') return arr.sort((a, b) => (n(b) === Infinity ? -1 : n(b)) - (n(a) === Infinity ? -1 : n(a)) || byName(a, b));
    if (state.sort === 'page') return arr;                       // order they appeared on the page
    if (state.sort === 'page-rev') return arr.reverse();
    return arr.sort((a, b) => n(a) - n(b) || byName(a, b));
  }

  function render() {
    const pred = FILTERS.find(([id]) => id === state.filter)[2];
    const q = state.search.toLowerCase();
    const arr = sortItems([...items.values()].filter((f) => pred(decisions[f.key])
      && (!q || f.name.toLowerCase().includes(q) || `${f.line1} ${f.line2}`.toLowerCase().includes(q))));
    visible = arr.map((f) => f.key);
    rowEls.clear();
    const frag = document.createDocumentFragment();
    for (const f of arr) { const r = makeRow(f); rowEls.set(f.key, r); frag.appendChild(r); }
    listEl.replaceChildren(frag);
    if (!arr.length) {
      const e = document.createElement('div'); e.className = 'empty';
      e.textContent = items.size ? 'Nothing here.' : `No ${A.many} loaded yet.`;
      listEl.appendChild(e);
    }
    state.focus = -1;
    refreshControls();
  }

  function setFocus(i) {
    if (!visible.length) return;
    i = Math.max(0, Math.min(visible.length - 1, i));
    rowEls.get(visible[state.focus])?.classList.remove('focus');
    state.focus = i;
    const el = rowEls.get(visible[i]);
    el.classList.add('focus');
    el.scrollIntoView({ block: 'nearest' });
  }

  function bulk(d) {
    if (state.running) return;
    for (const key of visible) if (decisions[key] !== 'done') { if (d) decisions[key] = d; else delete decisions[key]; }
    save(); disarm(); render();
  }

  function disarm() { if (state.armed) { state.armed = false; refreshControls(); } }

  // ---------- CSV ----------
  function exportCsv() {
    const esc = (s) => `"${String(s).replace(/"/g, '""')}"`;
    const lines = [['Name', 'URL', 'Details', 'Decision', 'Section'].map(esc).join(',')];
    for (const f of items.values()) {
      const d = decisions[f.key];
      lines.push([f.name, f.url, [f.line1, f.line2].filter(Boolean).join(' · '), d === 'cut' ? verbLc : (d || ''), A.label].map(esc).join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${SITE}-${sectionId}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // Decision words accepted on import (case-insensitive). Blank = leave as is; failed → retry.
  const DECISION_IN = { keep: 'keep', yes: 'keep', y: 'keep', k: 'keep',
    cut: 'cut', remove: 'cut', no: 'cut', n: 'cut', u: 'cut', x: 'cut',
    unfriend: 'cut', leave: 'cut', unlike: 'cut', unfollow: 'cut', cancel: 'cut', delete: 'cut',
    [verbLc]: 'cut', done: 'done', failed: 'cut' };

  function parseCsv(text) {
    text = text.replace(/^﻿/, '');
    const rows = []; let row = [], field = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; } else field += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += c;
    }
    if (field || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.some((v) => v.trim()));
  }

  function importCsv(text) {
    const rows = parseCsv(text);
    if (rows.length < 2) { log('Import: the file has no data rows.'); return; }
    const head = rows[0].map((h) => h.trim().toLowerCase());
    const iUrl = head.findIndex((h) => /url|link|profile/.test(h));
    const iName = head.findIndex((h) => h === 'name');
    const iDec = head.findIndex((h) => /decision|action|status/.test(h));
    const iSec = head.findIndex((h) => h === 'section');
    if (iDec < 0 || (iUrl < 0 && iName < 0)) { log('Import: need a "Decision" column plus a "URL" or "Name" column.'); return; }
    const byName = new Map();
    for (const f of items.values()) { const n = f.name.toLowerCase(); byName.set(n, byName.has(n) ? null : f.key); }
    const tally = { keep: 0, cut: 0, done: 0 }; let skipped = 0, unknown = 0, otherSection = 0;
    for (const r of rows.slice(1)) {
      if (iSec >= 0 && r[iSec] && r[iSec].trim() && r[iSec].trim() !== A.label) { otherSection++; continue; }
      const raw = (r[iDec] || '').trim().toLowerCase();
      if (!raw) continue;
      const d = DECISION_IN[raw];
      if (!d) { unknown++; continue; }
      let key = iUrl >= 0 ? A.keyFromUrl((r[iUrl] || '').trim())?.key : null;
      if (!key && iName >= 0) key = byName.get((r[iName] || '').trim().toLowerCase()) || null;
      if (!key) { skipped++; continue; }
      decisions[key] = d; tally[d]++;
    }
    save();
    log(`Import: ${tally.cut} ${VERB}, ${tally.keep} Keep, ${tally.done} Done applied.` +
      (skipped ? ` ${skipped} rows had no matchable URL/name.` : '') +
      (unknown ? ` ${unknown} rows had a decision I didn't recognize.` : '') +
      (otherSection ? ` ${otherSection} rows belong to another section — import them there.` : ''));
    recheckDone();
    if (items.size) log(`${counts().cut} of the loaded ${A.many} are now marked ${VERB}.`);
    else log(`Now click "Load all ${A.many}" — the imported decisions will apply as they load.`);
    disarm(); render();
  }

  // Anything marked Done that still shows up on a freshly loaded list wasn't actually removed.
  function recheckDone() {
    if (state.ranThisSession) return;
    const stale = [...items.values()].filter((f) => decisions[f.key] === 'done');
    if (!stale.length) return;
    for (const f of stale) decisions[f.key] = 'cut';
    save();
    log(`${stale.length} marked Done are still on the page — moved back to ${VERB} to retry.`);
  }

  // ---------- swipe mode ----------
  const swipeEl = $('swipe');
  const sw = { queue: [], i: 0, history: [], busy: false };

  function openSwipe() {
    if (state.running || state.loading || !items.size) return;
    sw.queue = sortItems([...items.values()].filter((f) => !decisions[f.key])).map((f) => f.key);
    sw.i = 0; sw.history = []; sw.busy = false;
    swipeEl.classList.add('on');
    drawDeck();
    swipeEl.focus({ preventScroll: true });
  }

  function closeSwipe() {
    swipeEl.classList.remove('on');
    render();
    listEl.focus({ preventScroll: true });
  }

  function buildCard(f, back) {
    const card = document.createElement('div');
    card.className = 'card' + (back ? ' back' : '') + (A.round ? '' : ' sq');
    const keep = document.createElement('div'); keep.className = 'stamp keep'; keep.textContent = 'KEEP';
    const cut = document.createElement('div'); cut.className = 'stamp cut'; cut.textContent = VERB.toUpperCase();
    let av;
    if (f.avatar) { av = document.createElement('img'); av.src = f.avatar; av.referrerPolicy = 'no-referrer'; av.draggable = false; }
    else av = document.createElement('div');
    av.className = 'big';
    const h = document.createElement('h2'); h.textContent = f.name;
    const l1 = document.createElement('div'); l1.className = 'mut'; l1.textContent = f.line1 || '';
    const l2 = document.createElement('div'); l2.className = 'inf'; l2.textContent = f.line2 || '';
    const a = document.createElement('a'); a.className = 'prof'; a.href = f.url; a.target = '_blank'; a.rel = 'noopener';
    a.textContent = 'Open ↗';
    card.append(keep, cut, av, h, l1, l2, a);
    return card;
  }

  function doneCard() {
    const card = document.createElement('div');
    card.className = 'card';
    card.style.cursor = 'default';
    const c = counts();
    const h = document.createElement('h2'); h.textContent = sw.queue.length ? 'All caught up 🎉' : 'Nothing left to review';
    const p = document.createElement('div'); p.className = 'mut';
    p.textContent = `${c.keep} keeping · ${c.cut} to ${verbLc} · ${c.review} skipped/unreviewed`;
    const b = document.createElement('button'); b.textContent = 'Back to list'; b.style.marginTop = '20px';
    b.onclick = closeSwipe;
    card.append(h, p, b);
    return card;
  }

  function drawDeck() {
    const deck = $('deck');
    const total = sw.queue.length;
    $('sProg').textContent = `${Math.min(sw.i, total)} / ${total} reviewed · ${counts().cut} marked to ${verbLc}`;
    $('sUndo').disabled = !sw.history.length;
    if (sw.i >= total) { deck.replaceChildren(doneCard()); return; }
    const kids = [];
    if (sw.i + 1 < total) kids.push(buildCard(items.get(sw.queue[sw.i + 1]), true));
    const top = buildCard(items.get(sw.queue[sw.i]), false);
    kids.push(top);
    deck.replaceChildren(...kids);
    attachDrag(top);
  }

  function decide(d) {                     // 'keep' | 'cut' | null (skip)
    if (sw.busy || sw.i >= sw.queue.length) return;
    const key = sw.queue[sw.i];
    sw.history.push({ key, prev: decisions[key] || null });
    if (d) setDecision(key, d);
    disarm();
    const top = $('deck').querySelector('.card:not(.back)');
    sw.busy = true;
    if (top) {
      top.classList.remove('drag');
      if (d) top.querySelector(d === 'keep' ? '.stamp.keep' : '.stamp.cut').style.opacity = '1';
      const dir = d === 'keep' ? 1 : d === 'cut' ? -1 : 0;
      top.style.transform = dir ? `translate(${dir * 650}px, -30px) rotate(${dir * 28}deg)` : 'translateY(520px)';
      top.style.opacity = '0';
    }
    setTimeout(() => { sw.i++; sw.busy = false; drawDeck(); }, 220);
  }

  function undo() {
    if (sw.busy || !sw.history.length) return;
    const { key, prev } = sw.history.pop();
    setDecision(key, prev);
    sw.i--;
    drawDeck();
  }

  function attachDrag(card) {
    const keep = card.querySelector('.stamp.keep'), cut = card.querySelector('.stamp.cut');
    let sx = 0, sy = 0, dx = 0, dy = 0, dragging = false;
    card.addEventListener('pointerdown', (e) => {
      if (e.target.closest('a') || sw.busy) return;
      dragging = true; sx = e.clientX; sy = e.clientY; dx = dy = 0;
      card.setPointerCapture(e.pointerId);
      card.classList.add('drag');
    });
    card.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      dx = e.clientX - sx; dy = e.clientY - sy;
      card.style.transform = `translate(${dx}px, ${dy}px) rotate(${dx / 18}deg)`;
      keep.style.opacity = String(Math.max(0, Math.min(1, dx / 100)));
      cut.style.opacity = String(Math.max(0, Math.min(1, -dx / 100)));
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      card.classList.remove('drag');
      if (dx > 110) decide('keep');
      else if (dx < -110) decide('cut');
      else if (dy > 150 && Math.abs(dx) < 80) decide(null);
      else { card.style.transform = ''; keep.style.opacity = '0'; cut.style.opacity = '0'; }
    };
    card.addEventListener('pointerup', end);
    card.addEventListener('pointercancel', end);
  }

  swipeEl.addEventListener('pointerdown', () => swipeEl.focus({ preventScroll: true }));
  swipeEl.addEventListener('keydown', (e) => {
    const key = sw.queue[sw.i];
    switch (e.key) {
      case 'ArrowRight': case 'l': case 'L': e.preventDefault(); decide('keep'); break;
      case 'ArrowLeft': case 'h': case 'H': e.preventDefault(); decide('cut'); break;
      case 'ArrowDown': case 's': case 'S': e.preventDefault(); decide(null); break;
      case 'z': case 'Z': case 'Backspace': e.preventDefault(); undo(); break;
      case 'o': case 'O': if (key) window.open(items.get(key).url, '_blank', 'noopener'); break;
      case 'Escape': e.preventDefault(); closeSwipe(); break;
      default: return;
    }
  });

  // ---------- wiring ----------
  $('swipeBtn').onclick = openSwipe;
  $('sClose').onclick = closeSwipe;
  $('sYes').onclick = () => decide('keep');
  $('sNo').onclick = () => decide('cut');
  $('sSkip').onclick = () => decide(null);
  $('sUndo').onclick = undo;
  for (const [id, p] of Object.entries(SPEEDS)) {
    const o = document.createElement('option'); o.value = id; o.textContent = p.label; $('speed').appendChild(o);
  }
  $('speed').value = speed;
  $('speed').onchange = (e) => applySpeed(e.target.value);
  $('section').onchange = (e) => startCleanup(e.target.value);
  $('load').onclick = loadAll;
  $('stopLoad').onclick = () => { state.stopLoad = true; };
  $('q').oninput = (e) => { state.search = e.target.value; render(); };
  $('sort').value = state.sort;
  $('sort').onchange = (e) => { state.sort = e.target.value; render(); };
  // Not saved between sessions on purpose: removing everything should be a fresh choice each time.
  $('stream').onchange = (e) => { state.stream = e.target.checked; disarm(); refreshControls(); };
  $('keepGoing').onchange = (e) => { state.keepGoing = e.target.checked; };
  $('allKeep').onclick = () => bulk('keep');
  $('allCut').onclick = () => bulk('cut');
  $('allClear').onclick = () => bulk(null);
  $('csv').onclick = exportCsv;
  $('csvIn').onclick = () => { if (!state.running) $('csvFile').click(); };
  $('csvFile').onchange = async () => {
    const input = $('csvFile');
    const file = input.files[0];
    input.value = '';
    if (file) importCsv(await file.text());
  };
  $('stop').onclick = () => { state.stop = true; setStatus('Stopping after the current one…'); };
  $('reset').onclick = (e) => {
    if (e.target.dataset.armed) { decisions = {}; save(); delete e.target.dataset.armed; e.target.textContent = 'Reset'; render(); return; }
    e.target.dataset.armed = '1'; e.target.textContent = 'Really reset?';
    setTimeout(() => { delete e.target.dataset.armed; e.target.textContent = 'Reset'; }, 4000);
  };
  let armTimer;
  $('run').onclick = () => {
    if (!state.armed) {
      state.armed = true; refreshControls();
      clearTimeout(armTimer); armTimer = setTimeout(disarm, 5000);
      return;
    }
    clearTimeout(armTimer); state.armed = false; run();
  };
  $('min').onclick = () => root.querySelector('.panel').classList.toggle('min');
  $('close').onclick = () => window.__fbCleanup.destroy();

  listEl.addEventListener('keydown', (e) => {
    const key = visible[state.focus];
    switch (e.key) {
      case 'ArrowDown': case 'j': e.preventDefault(); setFocus(state.focus + 1); break;
      case 'ArrowUp': e.preventDefault(); setFocus(state.focus - 1); break;
      case 'k': case 'K': if (key) { toggle(key, 'keep'); setFocus(state.focus + 1); } break;
      case 'u': case 'U': if (key) { toggle(key, 'cut'); setFocus(state.focus + 1); } break;
      case 'x': case 'X': case 'Backspace': if (key) { e.preventDefault(); toggle(key, decisions[key]); } break;
      case 'o': case 'O': if (key) window.open(items.get(key).url, '_blank', 'noopener'); break;
      default: return;
    }
  });
  root.addEventListener('keydown', (e) => e.stopPropagation());   // keep Facebook's shortcuts out of the panel
  root.addEventListener('keyup', (e) => e.stopPropagation());

  window.__fbCleanup = {
    destroy() { state.stop = true; state.stopLoad = true; host.remove(); delete window.__fbCleanup; },
    section: sectionId, items, decisions: () => decisions, CFG,
  };

  if (onPage && A.fetchAll) {
    const savedList = !A.hasData?.() && A.saved?.();
    if (A.hasData?.()) loadAll();          // just came back with the list
    else if (savedList) {                  // resume from the last loaded list without asking Venmo again
      for (const it of savedList) items.set(it.key, it);
      setStatus(`${items.size} ${A.many} from your last load. Click "Load all ${A.many}" to refresh the list.`);
    } else setStatus(`Click "Load all ${A.many}" to begin.`);
  } else if (onPage) {
    scan();
    setStatus(items.size ? `${items.size} ${A.many} on the page so far. Click "Load all ${A.many}" to get the rest.`
      : `Click "Load all ${A.many}" to begin.`);
  } else setStatus(`Open your ${A.label} page to load ${A.many}.`);
  const saved = Object.keys(decisions).length;
  if (saved) log(`Restored ${saved} saved ${A.label} decisions.`);
  render();
}

// =====================================================================================
// Entry point
// =====================================================================================
if (location.hostname === 'api.venmo.com') {
  // Tampermonkey runs here on every api.venmo.com page, so only act when the panel sent us here.
  // Pasted into the console, always act.
  if (typeof GM_info === 'undefined' || location.hash === VENMO_FETCH) venmoApiPage();
} else if (typeof GM_info !== 'undefined') {
  // Back from api.venmo.com with the list: open the panel straight away.
  if (SECTIONS.venmo.hasData() && SECTIONS.venmo.matches(new URL(location.href))) startCleanup('venmo');
  // Tampermonkey: a launcher button on any supported page. Facebook is a single-page app,
  // so the URL is re-checked every second rather than only on load.
  const btn = document.createElement('button');
  btn.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:2147483646;padding:10px 16px;border-radius:22px;border:none;background:#1877f2;color:#fff;font:600 14px system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.25);cursor:pointer;display:none';
  btn.onclick = () => startCleanup(sectionForPage());
  document.body.appendChild(btn);
  setInterval(() => {
    const id = sectionForPage();
    btn.textContent = id ? `🧹 Clean up ${SECTIONS[id].label}` : '';
    btn.style.display = id && !window.__fbCleanup ? 'block' : 'none';
  }, 1000);
} else {
  startCleanup(sectionForPage());
}
})();
