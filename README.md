# Facebook Cleanup

A userscript for reviewing Facebook friends, groups, pages and other activity one card at a time, swipe style, and then removing the ones you marked. Nothing is removed until you have reviewed everything and confirmed.

## Supported sections

| Section | Where to open it | Action |
|---|---|---|
| Friends | `facebook.com/me/friends` | Unfriend |
| Groups | `facebook.com/groups/joins` | Leave group |
| Pages & follows | Activity Log → Pages | Unlike |
| Reactions | Activity Log → Comments and reactions | Unlike |
| Comments | Activity Log → Comments and reactions | Delete |
| Event RSVPs | Activity Log → Events → Your event responses | Remove me from guest list |
| Activity Log (any) | Activity Log, any category (posts, photos, tags, searches…) | Move to trash, else Remove tag / Unlike / Delete / Hide from profile |
| Received requests | `facebook.com/friends/requests` | Delete (never Confirm) |
| Sent requests | `facebook.com/friends/requests` → View sent requests | Cancel request |
| Venmo friends | `account.venmo.com` (any page) | Unfriend |

Switch sections from the panel's dropdown. "Open … page" takes you to the right page.

## Install

Facebook must be set to **English**, because the script finds buttons and menus by their labels.

**Option A: Console (one-off).** Open the page for the section you want, open DevTools (Cmd+Option+J on Mac, Ctrl+Shift+J on Windows), paste the contents of `fb-cleanup.js` and press Enter.

**Option B: Tampermonkey.** Create a new Tampermonkey script, paste `fb-cleanup.js` over the template and save. A "Clean up …" button appears bottom-right on supported pages.

**Option C: Bookmarklet.** Run `node build-bookmarklet.js`, open `dist/bookmarklet.html` and drag the button to your bookmarks bar. Click it on any supported page. Rebuild and re-drag after changing `fb-cleanup.js`.

## Venmo friends

Venmo's website has no friends list, but it does have **⋯ → Unfriend** on each profile. "Load all friends" briefly goes to `api.venmo.com` to read your list (with your normal login), then comes back to venmo.com. Unfriending opens each profile you swiped left on and clicks ⋯ → Unfriend.

- **Tampermonkey (recommended for Venmo):** click "Load all friends" and both hops happen on their own.
- **Console:** paste the script on venmo.com and click "Load all friends". On the `api.venmo.com` page it lands on, paste it again. It loads your friends and returns to venmo.com, where you paste it a third time.

Each profile loads fresh in a hidden frame, and after clicking Unfriend the script loads it once more to make sure it stuck. Anyone marked Done who still shows up the next time you load your list goes back to Unfriend. Venmo's terms forbid automated use, and an account problem on Venmo is worse than a Facebook action block, so use the Careful speed.

## Usage

1. **Load all**: auto-scrolls until the list stops growing.
2. **Swipe review**: shows one card for each item you haven't decided on yet.

   | Key / gesture | Action |
   |---|---|
   | → / swipe right / ✓ | Keep |
   | ← / swipe left / ✕ | Remove |
   | ↓ / swipe down | Skip |
   | Z or Backspace | Undo |
   | O | Open in new tab |
   | Esc | Back to list |

3. **List view**: filter by Keep / Remove / To review. ↑↓ to move, K keep, U remove, X clear, O open.
4. **Export CSV** (recommended) to keep a record. **Import CSV** restores decisions later.
5. Click the red button, then click again to confirm. **Stop** works at any time.

**Keep loading (Activity Log sections only):** tick "Keep loading" next to the Remove button to skip the load and review steps. It removes everything on the page that isn't marked Keep, scrolls to load more as it runs out, and stops when nothing new loads. It's off each time you open the panel.

**Continue on failures:** on by default. Entries that fail are marked Failed and skipped. Untick it to stop after several failures in a row.

Decisions are saved per section in your browser.

## Caveats

This automates clicks on facebook.com, which is against Facebook's terms and can trigger a temporary "action blocked" limit. To reduce that risk, delays are randomized and runs pause between batches. The script always stops itself if it sees a block warning. Failed entries are skipped and the run keeps going; untick "Continue on failures" to make it stop after too many failures in a row instead. Use at your own risk.

## Credits

Started from [matsyui/Facebook-Scripts](https://github.com/matsyui/Facebook-Scripts) (`auto-unfriend.md`). Those portions are copyright (c) 2025 Mathew, used under the MIT License.

## License

MIT. See [LICENSE](LICENSE).
