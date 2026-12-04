(() => {
  const locale = document.documentElement.dataset.pageLocale;
  const links = [...document.querySelectorAll('.page-languages a')];
  const query = new URLSearchParams(location.search);
  const requested = query.get('lang');
  const requestedLink = links.find((link) => link.hreflang === requested);
  if (locale === 'en' && requestedLink && requested !== locale) {
    const target = new URL(requestedLink.href);
    query.delete('lang');
    target.search = query.toString();
    target.hash = location.hash;
    location.replace(target.href);
    return;
  }

  const panel = document.getElementById('language-panel');
  const trigger = document.getElementById('language-trigger');
  const scrim = document.getElementById('language-scrim');
  const close = document.getElementById('language-close');
  const options = document.getElementById('language-options');
  for (const link of links) options.append(link.cloneNode(true));

  function updateFragments() {
    for (const link of document.querySelectorAll('.page-languages a, .language-options a')) {
      const target = new URL(link.href);
      target.search = location.search;
      target.searchParams.delete('lang');
      target.hash = location.hash;
      link.href = target.href;
    }
  }

  function toggle(open) {
    if (open) {
      panel.inert = false;
      panel.classList.add('is-open');
    } else {
      trigger.focus();
      panel.classList.remove('is-open');
      panel.inert = true;
    }
    panel.setAttribute('aria-hidden', String(!open));
    scrim.classList.toggle('is-open', open);
    trigger.setAttribute('aria-expanded', String(open));
    document.body.classList.toggle('language-panel-open', open);
    if (open) options.querySelector('[aria-current="page"]').focus();
  }

  trigger.addEventListener('click', () => toggle(true));
  close.addEventListener('click', () => toggle(false));
  scrim.addEventListener('click', () => toggle(false));
  document.addEventListener('keydown', (event) => {
    if (!panel.classList.contains('is-open')) return;
    if (event.key === 'Escape') toggle(false);
    if (event.key !== 'Tab') return;
    const first = close;
    const last = options.lastElementChild;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  window.addEventListener('hashchange', updateFragments);
  updateFragments();
  trigger.hidden = false;
})();
