import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const pages = ['index.html', 'holiday.html', 'development.html'];
const homeScript = 'homepage-translations.js';
const storyScripts = ['story-data.js', 'translations.js', 'app.js'];

function pageFile(page, locale) {
  return locale === 'en' ? page : [locale, page].join('/');
}

function pagePath(page, locale) {
  return pageFile(page, locale).replace(/index\.html$/, '');
}

function relativeHref(from, to) {
  const relative = path.posix.relative(path.posix.dirname(from), to || '.');
  return (relative || '.') + (to.endsWith('/') || !to ? '/' : '');
}

function appendLink(document, rel, href, hreflang) {
  const link = document.createElement('link');
  link.rel = rel;
  link.href = href;
  if (hreflang) link.hreflang = hreflang;
  document.head.append(link);
}

function setMeta(document, attribute, key, content) {
  let meta = document.head.querySelector('meta[' + attribute + '="' + key + '"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute(attribute, key);
    document.head.append(meta);
  }
  meta.content = content;
}

function localizeReferences(root, page, locale, siteUrl, versions) {
  const sourceUrl = new URL(page, siteUrl);
  const from = pageFile(page, locale);
  for (const node of root.querySelectorAll('[href], [src]')) {
    for (const attribute of ['href', 'src']) {
      const raw = node.getAttribute(attribute);
      if (!raw || raw.startsWith('#')) continue;
      const url = new URL(raw, sourceUrl);
      if (url.origin !== siteUrl.origin || !url.pathname.startsWith(siteUrl.pathname)) continue;
      const target = url.pathname.slice(siteUrl.pathname.length);
      const route = target || 'index.html';
      const localized = node.localName === 'a' && attribute === 'href' && pages.includes(route);
      const revision = versions.get(target);
      if (revision) url.searchParams.set('v', revision);
      if (!localized && !revision && locale === 'en') continue;
      if (!localized && !revision && /^[a-z]+:|^\/\//i.test(raw)) continue;
      node.setAttribute(
        attribute,
        relativeHref(from, localized ? pagePath(route, locale) : target) + url.search + url.hash,
      );
    }
  }
  for (const template of root.querySelectorAll('template'))
    localizeReferences(template.content, page, locale, siteUrl, versions);
}

function addLanguageLinks(document, page, locale, languages, scriptVersion) {
  const details = document.createElement('details');
  details.className = 'page-languages';
  const summary = document.createElement('summary');
  summary.textContent = document.getElementById('language-panel-title').textContent;
  details.append(summary);
  const list = document.createElement('ul');
  for (const [code, label] of languages) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = relativeHref(pageFile(page, locale), pagePath(page, code));
    link.lang = code;
    link.hreflang = code;
    link.textContent = label;
    if (code === locale) link.setAttribute('aria-current', 'page');
    item.append(link);
    list.append(item);
  }
  details.append(list);
  document.querySelector('footer').before(details);
  document.getElementById('language-trigger').hidden = true;
  const script = document.createElement('script');
  script.src = relativeHref(pageFile(page, locale), 'page-languages.js') + '?v=' + scriptVersion;
  script.defer = true;
  document.head.append(script);
}

export async function buildLocalizedPages(siteDirectory, siteUrl, writeArtifact) {
  const read = (file) => readFile(path.join(siteDirectory, file), 'utf8');
  const inputs = new Map(
    await Promise.all(
      [...pages, homeScript, ...storyScripts, 'styles.css', 'page-languages.js'].map(
        async (file) => [file, await read(file)],
      ),
    ),
  );
  const version = (file) =>
    createHash('sha256').update(inputs.get(file)).digest('hex').slice(0, 12);
  const versions = new Map(['styles.css', homeScript].map((file) => [file, version(file)]));
  const urls = [];
  const menuDocument = new JSDOM(inputs.get('index.html'), { runScripts: 'outside-only' });
  menuDocument.window.NCF_PAGE_BUILD_LOCALE = 'en';
  menuDocument.window.eval(inputs.get(homeScript));
  const languages = Array.from(menuDocument.window.NCF_HOME.languages);
  menuDocument.window.close();

  for (const [locale] of languages) {
    for (const page of pages) {
      const dom = new JSDOM(inputs.get(page), { runScripts: 'outside-only' });
      const { window } = dom;
      try {
        const { document } = window;
        const scripts = page === 'index.html' ? [homeScript] : storyScripts;
        window.NCF_PAGE_BUILD_LOCALE = locale;
        for (const script of scripts) window.eval(inputs.get(script));
        if (document.documentElement.lang !== locale)
          throw new Error('Missing render for ' + page + ' (' + locale + ')');

        document.documentElement.dir = 'ltr';
        document.documentElement.dataset.pageLocale = locale;
        if (locale !== 'en')
          document.querySelector('meta[name="google-site-verification"]')?.remove();
        if (page !== 'index.html')
          for (const script of document.querySelectorAll('script[src]')) script.remove();

        const description = document.querySelector('meta[name="description"]').content;
        for (const [attribute, prefix] of [
          ['property', 'og'],
          ['name', 'twitter'],
        ]) {
          setMeta(document, attribute, prefix + ':title', document.title);
          setMeta(document, attribute, prefix + ':description', description);
        }

        localizeReferences(document, page, locale, siteUrl, versions);
        const canonical = new URL(pagePath(page, locale), siteUrl).href;
        document.querySelector('link[rel="canonical"]')?.remove();
        appendLink(document, 'canonical', canonical);
        for (const [code] of languages)
          appendLink(document, 'alternate', new URL(pagePath(page, code), siteUrl).href, code);
        appendLink(document, 'alternate', new URL(pagePath(page, 'en'), siteUrl).href, 'x-default');
        setMeta(document, 'property', 'og:url', canonical);
        addLanguageLinks(document, page, locale, languages, version('page-languages.js'));

        await writeArtifact(pageFile(page, locale), dom.serialize() + '\n');
        urls.push(canonical);
      } finally {
        window.close();
      }
    }
  }
  return urls;
}
