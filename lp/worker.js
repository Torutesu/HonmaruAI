// The pages themselves are static files. This answers "/" and sends each
// visitor to the page in their language:
//
//   1. an old ?lang= link keeps working (a permanent redirect);
//   2. a language chosen on the page — the hm_lang cookie — wins;
//   3. otherwise Japan gets /ja/ and everyone else /en/, by the country
//      Cloudflare sees the request come from.
//
// The redirect is private and varies on the cookie, so no cache hands one
// visitor's language to the next.
//
// Once the page has its own domain, the other addresses it answers on — the
// pages.dev one and www. — send people there, path and all, so the domain is
// the only address anyone shares. Preview deployments (<hash>.<project>.pages.dev)
// are left alone. build.mjs writes the domain into CANONICAL.

const LANGS = ['en', 'ja', 'es', 'fr', 'de'];
const CANONICAL = '';
const RELEASES = 'https://github.com/Torutesu/HonmaruAI/releases';

function pickLanguage(request) {
  const url = new URL(request.url);
  const asked = url.searchParams.get('lang');
  if (LANGS.includes(asked)) return { lang: asked, permanent: true };
  const chosen = /(?:^|;\s*)hm_lang=([a-z]{2})(?:;|$)/.exec(request.headers.get('Cookie') || '');
  if (chosen && LANGS.includes(chosen[1])) return { lang: chosen[1], permanent: false };
  const country = request.cf && request.cf.country;
  return { lang: country === 'JP' ? 'ja' : 'en', permanent: false };
}

function isAlias(host, canonical) {
  return host === 'www.' + canonical || /^[^.]+\.pages\.dev$/.test(host);
}

async function macInstaller() {
  // The release workflows carry the Mac feed and its files forward even
  // when only another platform gets an update. Keep the tag GitHub picked
  // for the feed so the installer still comes from that same release.
  const latest = await fetch(RELEASES + '/latest/download/latest-mac.yml', { redirect: 'manual' });
  const feedUrl = latest.headers.get('Location');
  if (!feedUrl?.startsWith(RELEASES + '/download/') || !feedUrl.endsWith('/latest-mac.yml')) return;
  const feed = await fetch(feedUrl);
  if (!feed.ok) return;

  const dmg = /^[ \t]*-[ \t]+url:[ \t]+(['"]?)([a-z0-9._ -]+\.dmg)\1[ \t]*\r?$/im.exec(await feed.text());
  if (dmg) return feedUrl.slice(0, -'latest-mac.yml'.length) + dmg[2].replace(/ /g, '-');
}

export function makeWorker(canonical) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (canonical && isAlias(url.hostname, canonical)) {
        return Response.redirect('https://' + canonical + url.pathname + url.search, 301);
      }
      if (url.pathname === '/download/mac') {
        const installer = await macInstaller().catch(() => undefined);
        return new Response(null, {
          status: 302,
          headers: {
            Location: installer || RELEASES + '/latest',
            'Cache-Control': 'no-store',
          },
        });
      }
      if (url.pathname !== '/') return env.ASSETS.fetch(request);
      const { lang, permanent } = pickLanguage(request);
      url.searchParams.delete('lang');
      return new Response(null, {
        status: permanent ? 301 : 302,
        headers: {
          Location: '/' + lang + '/' + url.search,
          'Cache-Control': 'private, no-store',
          Vary: 'Cookie',
        },
      });
    },
  };
}

export default makeWorker(CANONICAL);
