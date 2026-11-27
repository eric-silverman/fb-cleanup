// Builds dist/bookmarklet.html: a page with a link you drag to your bookmarks bar.
// Usage: node build-bookmarklet.js
// The whole script is inlined, because Facebook's CSP blocks loading it from another URL.
const fs = require('fs');
const src = fs.readFileSync(`${__dirname}/fb-cleanup.js`, 'utf8');
new Function(src); // throws on a syntax error, so a broken bookmarklet never gets written
const href = 'javascript:' + encodeURIComponent(src);
fs.mkdirSync(`${__dirname}/dist`, { recursive: true });
fs.writeFileSync(`${__dirname}/dist/bookmarklet.html`, `<!doctype html>
<meta charset="utf-8"><title>Facebook Cleanup bookmarklet</title>
<body style="font:16px system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 16px;line-height:1.5">
<h1>Facebook Cleanup</h1>
<p>Drag this to your bookmarks bar:</p>
<p><a href="${href}" style="display:inline-block;padding:10px 18px;border-radius:22px;background:#1877f2;color:#fff;font-weight:600;text-decoration:none">🧹 FB Cleanup</a></p>
<p>Then open a supported Facebook page (e.g. facebook.com/me/friends) and click the bookmark.
Rebuild and re-drag after changing <code>fb-cleanup.js</code>.</p>
`);
console.log(`Wrote dist/bookmarklet.html (${(href.length / 1024).toFixed(0)} KB bookmark)`);
