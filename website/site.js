// site.js — small bits of vanilla JS for the Onhand landing page.

const ONHAND_RELEASE = {
  version: '0.5.2',
  repo: 'https://github.com/Phineas1500/Onhand',
  sponsor: 'https://github.com/sponsors/Phineas1500',
};

const ONHAND_ANALYTICS = {
  chromeStoreEvent: 'chrome_store_click',
  firefoxStoreEvent: 'firefox_store_click',
  edgeStoreEvent: 'edge_store_click',
  releaseDownloadEvent: 'download_zip_click',
  githubSourceEvent: 'github_source_click',
  sponsorEvent: 'sponsor_click',
  demoVideoEvent: 'demo_video_play',
  phoneShareEvent: 'phone_share_click',
  // The interactive demo. Each carries fixed words and numbers only, never
  // anything a visitor typed into its question box.
  demoAskEvent: 'demo_ask',
  demoCitationEvent: 'demo_cite_click',
  demoTabEvent: 'demo_tab_click',
  demoOwnQuestionEvent: 'demo_own_question',
  demoReplayEvent: 'demo_replay',
  demoInstallEvent: 'demo_install_click',
};

const ONHAND_STORE = {
  url: 'https://chromewebstore.google.com/detail/ogjmncmkpgdkkcibdiacmagaehjohljb',
  approvedVersion: '0.5.2',
  pendingVersion: null,
};

// Firefox and Edge visitors install from their own browser's store. Every
// other desktop browser (Chrome, Brave, Opera, Vivaldi, Arc) uses the Chrome
// Web Store.
const ONHAND_BROWSER_STORES = {
  firefox: {
    url: 'https://addons.mozilla.org/firefox/addon/onhand-ai/',
    browser: 'Firefox',
    store: 'Firefox Add-ons',
    event: ONHAND_ANALYTICS.firefoxStoreEvent,
  },
  edge: {
    url: 'https://microsoftedge.microsoft.com/addons/detail/icbhigkjjhkcheejmdfkfhiljnkommoj',
    browser: 'Edge',
    store: 'Edge Add-ons',
    event: ONHAND_ANALYTICS.edgeStoreEvent,
  },
};

// Phones and tablets can't run browser extensions, so there the install
// buttons send the site to the visitor's computer instead of opening a store
// listing they can't use. The link is tagged so GA shows when it comes back.
const ONHAND_SEND_TO_COMPUTER = {
  url: 'https://useonhand.com/?utm_source=phone&utm_medium=share&utm_campaign=send-to-computer',
  subject: 'Onhand, for my computer',
  text: 'Install Onhand on my computer:',
};

function trackConversion(eventName, category, label, data){
  if (typeof window.gtag === 'function') {
    window.gtag('event', eventName, {
      ...data,
      event_category: category,
      event_label: label,
      transport_type: 'beacon',
    });
  }
  if (window.umami && typeof window.umami.track === 'function') {
    window.umami.track(eventName, data);
  }
}

function isHandheldDevice(){
  const ua = navigator.userAgent || '';
  if (/CrOS/.test(ua)) return false;
  if (navigator.userAgentData && navigator.userAgentData.mobile) return true;
  if (/Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua)) return true;
  // iPadOS asks for desktop sites with a Mac user agent; Macs have no touch screen.
  return /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
}

// Firefox forks (LibreWolf, Zen, Waterfox) keep "Firefox/" in their user
// agent and install from Firefox Add-ons too.
function storeBrowser(){
  const ua = navigator.userAgent || '';
  const brands = (navigator.userAgentData && navigator.userAgentData.brands) || [];
  if (/\bEdg\//.test(ua) || brands.some(({ brand }) => brand === 'Microsoft Edge')) return 'edge';
  if (/\bFirefox\//.test(ua)) return 'firefox';
  return 'chrome';
}

// 0a) Phones: relabel the install buttons and send the link instead. Plain
//     text links to the store (in support steps, say) stay as they are.
(function(){
  if (!isHandheldDevice()) return;
  document.documentElement.classList.add('is-handheld');
  const { url, subject, text } = ONHAND_SEND_TO_COMPUTER;
  const mailto = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(`${text} ${url}`)}`;
  const labels = [
    ['.nav-cta', '.nav-cta-label', 'Send link'],
    ['.btn-primary, .release-download', 'span:not(.mc)', 'Send to my computer'],
    ['.inline-action', null, 'Send Onhand to my computer ↗'],
    ['.demo-cta', null, 'Send to my computer'],
  ];

  async function send(node){
    let result = 'mailto';
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: subject, text, url });
        result = 'shared';
      } catch (error) {
        // A closed share sheet is a choice; anything else falls back to email.
        result = error && error.name === 'AbortError' ? 'cancelled' : 'mailto';
      }
    }
    trackConversion(ONHAND_ANALYTICS.phoneShareEvent, 'install', url, {
      result,
      link_url: url,
      link_text: node.textContent.replace(/\s+/g, ' ').trim(),
    });
    if (result === 'mailto') window.location.href = mailto;
  }

  document.querySelectorAll('[data-onhand-store-link]').forEach((node) => {
    const match = labels.find(([selector]) => node.matches(selector));
    if (!match) return;
    const [, labelSelector, label] = match;
    const labelNode = labelSelector ? node.querySelector(labelSelector) : node;
    if (!labelNode) return;
    labelNode.textContent = label;
    node.href = mailto;
    node.removeAttribute('target');
    node.setAttribute('data-onhand-send-to-computer', '');
    node.setAttribute('data-onhand-analytics-event', ONHAND_ANALYTICS.phoneShareEvent);
    node.addEventListener('click', (event) => {
      event.preventDefault();
      send(node);
    });
  });

  const ctas = document.querySelector('.hero-ctas');
  if (ctas && ctas.querySelector('[data-onhand-send-to-computer]')) {
    const note = document.createElement('p');
    note.className = 'handheld-note';
    note.textContent = "Onhand runs in Chrome, Edge or Firefox on a computer. Phones can't add browser extensions, so send yourself the link and install it there.";
    ctas.after(note);
  }
})();

// 0) Release metadata: keep visible version labels and release links in sync.
(function(){
  const version = ONHAND_RELEASE.version.replace(/^v/i, '');
  const versionLabel = `v${version}`;
  const fileName = `onhand-${versionLabel}-chrome.zip`;
  const releaseUrl = `${ONHAND_RELEASE.repo}/releases/tag/${versionLabel}`;
  const downloadUrl = `${ONHAND_RELEASE.repo}/releases/download/${versionLabel}/${fileName}`;
  const downloadEventName = ONHAND_ANALYTICS.releaseDownloadEvent;
  const chromeStoreEventName = ONHAND_ANALYTICS.chromeStoreEvent;
  const githubSourceEventName = ONHAND_ANALYTICS.githubSourceEvent;
  const sponsorEventName = ONHAND_ANALYTICS.sponsorEvent;

  function releaseDownloadData(node){
    return {
      release_version: versionLabel,
      file_name: fileName,
      link_url: downloadUrl,
      link_text: node.textContent.replace(/\s+/g, ' ').trim(),
    };
  }

  function trackReleaseDownload(node, onTracked){
    const data = releaseDownloadData(node);

    if (typeof window.gtag === 'function') {
      const gaData = {
        ...data,
        event_category: 'release',
        event_label: fileName,
        transport_type: 'beacon',
      };
      if (onTracked) gaData.event_callback = onTracked;
      window.gtag('event', downloadEventName, gaData);
    }

    if (window.umami && typeof window.umami.track === 'function') {
      window.umami.track(downloadEventName, data);
    }
  }

  function isPlainLeftClick(event){
    return event.button === 0
      && !event.altKey
      && !event.ctrlKey
      && !event.metaKey
      && !event.shiftKey
      && !event.currentTarget.target;
  }

  document.querySelectorAll('[data-onhand-version-label]').forEach((node) => {
    node.textContent = versionLabel;
  });
  document.querySelectorAll('[data-onhand-release-file]').forEach((node) => {
    node.textContent = fileName;
  });
  document.querySelectorAll('[data-onhand-release-download]').forEach((node) => {
    node.href = downloadUrl;
    node.setAttribute('data-onhand-analytics-event', downloadEventName);
    node.addEventListener('click', (event) => {
      const shouldDelayNavigation = isPlainLeftClick(event);
      let didNavigate = false;
      const navigate = () => {
        if (didNavigate) return;
        didNavigate = true;
        window.location.href = node.href;
      };

      if (shouldDelayNavigation) event.preventDefault();
      trackReleaseDownload(node, shouldDelayNavigation ? navigate : undefined);
      if (shouldDelayNavigation) setTimeout(navigate, 250);
    });
  });
  document.querySelectorAll('[data-onhand-release-notes]').forEach((node) => {
    node.href = releaseUrl;
  });

  // In Firefox and Edge the install buttons say "Add to Firefox" or "Add to
  // Edge" and open that browser's store. Text links that name the Chrome Web
  // Store (the support page's update steps) keep pointing there.
  const browserStore = isHandheldDevice() ? null : ONHAND_BROWSER_STORES[storeBrowser()];
  document.querySelectorAll('[data-onhand-store-link]').forEach((node) => {
    if (node.hasAttribute('data-onhand-send-to-computer')) return;
    // A guide about one browser (the Firefox guide) names that browser's
    // store on its own buttons and links, whatever the visitor is using.
    const fixedStore = ONHAND_BROWSER_STORES[node.getAttribute('data-onhand-fixed-store')] || null;
    const store = fixedStore || (browserStore && node.matches('.nav-cta, .btn-primary, .release-download, .inline-action, .demo-cta') ? browserStore : null);
    if (store && !fixedStore) {
      const labelNode = node.querySelector('.nav-cta-label, span:not(.mc)') || node;
      labelNode.textContent = labelNode.textContent.replace('Chrome', store.browser);
    }
    const url = store ? store.url : ONHAND_STORE.url;
    const eventName = store ? store.event : chromeStoreEventName;
    node.href = url;
    node.setAttribute('data-onhand-analytics-event', eventName);
    node.addEventListener('click', () => {
      const linkData = {
        link_url: url,
        link_text: node.textContent.replace(/\s+/g, ' ').trim(),
      };
      trackConversion(eventName, 'install', url, store ? linkData : {
        store_version: ONHAND_STORE.approvedVersion,
        pending_version: ONHAND_STORE.pendingVersion || '',
        ...linkData,
      });
    });
  });
  // Then "Also on Firefox and Edge" reads "Also on Chrome and Edge" in
  // Firefox, and the install steps name the visitor's store.
  if (browserStore) {
    const chromeNames = { [browserStore.browser]: 'Chrome', [browserStore.store]: 'Chrome Web Store' };
    document.querySelectorAll(`a[href="${browserStore.url}"]:not([data-onhand-store-link])`).forEach((node) => {
      node.href = ONHAND_STORE.url;
      node.textContent = chromeNames[node.textContent.trim()] || node.textContent;
    });
    document.querySelectorAll('[data-onhand-browser-name]').forEach((node) => {
      node.textContent = browserStore.browser;
    });
    document.querySelectorAll('[data-onhand-store-name]').forEach((node) => {
      node.textContent = browserStore.store;
    });
    document.querySelectorAll('[data-onhand-other-browsers]').forEach((node) => {
      node.textContent = node.textContent.replace(browserStore.browser, 'Chrome');
    });
  }
  document.querySelectorAll('[data-onhand-source-link]').forEach((node) => {
    node.href = ONHAND_RELEASE.repo;
    node.setAttribute('data-onhand-analytics-event', githubSourceEventName);
    node.addEventListener('click', () => {
      trackConversion(githubSourceEventName, 'source', ONHAND_RELEASE.repo, {
        release_version: versionLabel,
        link_url: ONHAND_RELEASE.repo,
        link_text: node.textContent.replace(/\s+/g, ' ').trim(),
      });
    });
  });
  document.querySelectorAll('[data-onhand-sponsor-link]').forEach((node) => {
    node.href = ONHAND_RELEASE.sponsor;
    node.setAttribute('data-onhand-analytics-event', sponsorEventName);
    node.addEventListener('click', () => {
      trackConversion(sponsorEventName, 'support', ONHAND_RELEASE.sponsor, {
        release_version: versionLabel,
        link_url: ONHAND_RELEASE.sponsor,
        link_text: node.textContent.replace(/\s+/g, ' ').trim(),
      });
    });
  });
  document.querySelectorAll('[data-onhand-store-version]').forEach((node) => {
    node.textContent = `v${ONHAND_STORE.approvedVersion}`;
  });
  document.querySelectorAll('[data-onhand-pending-version]').forEach((node) => {
    node.textContent = ONHAND_STORE.pendingVersion ? `v${ONHAND_STORE.pendingVersion}` : '';
  });
})();

// 1) Interactive product demo: a scripted copy of the real side panel beside a
//    small browser. It asks a question, goes through the steps Onhand reports,
//    places highlights and notes on the page, and writes its answer word by
//    word; then the visitor sends the next question, switches tabs, and follows
//    citations to their passages. No model runs and nothing is sent anywhere:
//    the three answers are in the page's own markup, which is also what shows
//    without JavaScript. What a visitor types into the box is never recorded.
(function(){
  const demo = document.querySelector('[data-onhand-demo]');
  if (!demo) return;
  const one = (selector, root = demo) => root.querySelector(selector);
  const all = (selector, root = demo) => Array.from(root.querySelectorAll(selector));
  const reduceMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const panel = one('.demo-panel');
  const scroller = one('[data-demo-scroller]');
  const composer = one('[data-demo-composer]');
  const input = one('[data-demo-input]');
  const sendButton = one('[data-demo-send]');
  const hint = one('[data-demo-hint]');
  const titleEl = one('[data-demo-title]');
  const emptyEl = one('[data-demo-empty]');
  const indexEl = one('[data-demo-index]');
  const indexCount = one('[data-demo-index-count]');
  const indexRows = all('[data-demo-index-row]');
  const addressEl = one('[data-demo-address]');
  const notice = one('[data-demo-notice]');
  const noticeTitle = one('[data-demo-notice-title]');
  const noticeText = one('[data-demo-notice-text]');
  const noticeCta = one('[data-demo-notice-cta]');
  const noticeGo = one('[data-demo-notice-go]');
  const noticeClose = one('[data-demo-notice-close]');
  const tabButtons = all('[data-demo-tab-button]');
  const citeButtons = all('[data-demo-cite]');
  const views = {};
  all('[data-demo-view]').forEach((view) => { views[view.dataset.demoView] = view; });
  const marks = {};
  all('[data-demo-mark]').forEach((el) => {
    marks[el.dataset.demoMark] = { el, note: null, view: el.closest('[data-demo-view]').dataset.demoView, on: false, noteOn: false };
  });
  all('[data-demo-note]').forEach((el) => { if (marks[el.dataset.demoNote]) marks[el.dataset.demoNote].note = el; });
  const turns = all('[data-demo-turn]').map((el) => ({
    el,
    question: one('.onhand-q', el).textContent.trim(),
    progress: one('[data-demo-progress]', el),
    summary: one('[data-demo-progress] summary', el),
    steps: all('[data-demo-step]', el),
    response: one('[data-demo-response]', el),
    after: one('[data-demo-after]', el),
    units: [],
    blocks: [],
  }));

  const PLACEHOLDER = input.getAttribute('placeholder');
  const HINTS = {
    idle: hint.textContent,
    suggestion: 'tab use suggestion · enter ask · shift+enter newline',
    busy: 'Onhand is responding · press Stop to cancel',
  };
  const NOTICES = {
    tabs: { title: 'Two tabs, one answer', text: 'Highlight [3] is in the lecture PDF, in the other tab. Onhand marked it there without leaving this page.', go: 3, close: 'Close' },
    tabsFromPdf: { title: 'Two tabs, one answer', text: 'Highlight [4] is in the article, in the other tab. Onhand marked it there without leaving this page.', go: 4, close: 'Close' },
    end: { title: 'That was the demo', text: 'Onhand does this on any page or PDF you have open, with your own questions.', cta: true, close: 'Start again', restart: true },
    own: { title: 'This demo plays prepared questions', text: 'In Onhand you can ask anything about the page you have open.', cta: true, close: 'Close' },
  };

  let run = 0;          // changes when the demo starts over: steps of an older run stop
  let fast = false;     // Stop was pressed: the rest of the answer arrives at once
  let busy = false;
  let asked = 0;        // how many of the prepared questions have been asked
  let activeTab = 'web';
  let suggestion = '';
  let pinned = true;    // the conversation follows the answer until the reader scrolls away
  let waiting = [];
  let begun = false;

  // A wait that ends early when Stop is pressed, and reports whether its run is still the current one.
  const pause = (ms, id) => new Promise((resolve) => {
    if (fast || reduceMotion) return resolve(id === run);
    const entry = { done: () => resolve(id === run) };
    entry.timer = window.setTimeout(() => { waiting = waiting.filter((other) => other !== entry); entry.done(); }, ms);
    waiting.push(entry);
  });
  const flush = () => { const list = waiting; waiting = []; list.forEach((entry) => { window.clearTimeout(entry.timer); entry.done(); }); };
  const flash = (el, name, ms) => {
    if (!el || reduceMotion) return;
    el.classList.remove(name);
    void el.offsetWidth;
    el.classList.add(name);
    window.setTimeout(() => el.classList.remove(name), ms);
  };
  const track = (name, data) => { if (typeof trackConversion === 'function') trackConversion(name, 'demo', name, data || {}); };
  const trackedOnce = new Set();
  const trackOnce = (name, data) => { if (trackedOnce.has(name)) return; trackedOnce.add(name); track(name, data); };

  // --- an answer is split into the pieces it is written in: words, and whole citations, code and formulas ---
  function splitForWriting(turn){
    const walk = (node) => {
      Array.from(node.childNodes).forEach((child) => {
        if (child.nodeType === 3) {
          const words = child.textContent.match(/\s*\S+\s*/g);
          if (!words) return;
          const pieces = document.createDocumentFragment();
          words.forEach((word) => {
            const span = document.createElement('span');
            span.className = 'w';
            span.textContent = word;
            pieces.append(span);
            turn.units.push(span);
          });
          child.replaceWith(pieces);
        } else if (child.nodeType === 1) {
          if (child.matches('.reply-citations, code, math')) { child.classList.add('w'); turn.units.push(child); }
          else { if (child.matches('p, li, ol, ul')) turn.blocks.push(child); walk(child); }
        }
      });
    };
    walk(turn.response);
    turn.thinking = document.createElement('p');
    turn.thinking.className = 'onhand-thinking';
    turn.thinking.textContent = 'Thinking…';
    turn.thinking.hidden = true;
    turn.response.before(turn.thinking);
  }
  const cursor = document.createElement('span');
  cursor.className = 'onhand-cursor';
  cursor.setAttribute('aria-hidden', 'true');
  function writeUnit(unit){
    unit.classList.add('is-in');
    for (let el = unit.parentElement; el && el !== unit.closest('[data-demo-response]'); el = el.parentElement) el.classList.add('is-started');
  }

  // --- the page: tabs, marks, and going to a mark ---
  const tabButton = (name) => tabButtons.find((button) => button.dataset.demoTabButton === name);
  const scrollBoxOf = (view) => (view.matches('[data-demo-scroll]') ? view : one('[data-demo-scroll]', view));
  function setTab(name){
    if (!views[name]) return;
    activeTab = name;
    demo.dataset.demoTab = name;
    Object.keys(views).forEach((key) => { views[key].hidden = key !== name; });
    tabButtons.forEach((button) => {
      const on = button.dataset.demoTabButton === name;
      button.classList.toggle('is-active', on);
      button.setAttribute('aria-selected', String(on));
      button.tabIndex = on ? 0 : -1;
      if (on) button.classList.remove('has-new');
    });
    addressEl.textContent = views[name].dataset.demoAddressText || '';
    renderIndex();
  }
  function renderIndex(){
    let highlights = 0;
    let notes = 0;
    indexRows.forEach((row) => {
      const mark = marks[row.dataset.demoIndexRow];
      const shown = Boolean(mark && mark.on && mark.view === activeTab);
      row.hidden = !shown;
      const noteRow = one('.onhand-index-note-preview', row);
      if (noteRow) noteRow.hidden = !(shown && mark.noteOn);
      if (shown) { highlights += 1; if (mark.noteOn) notes += 1; }
    });
    indexEl.hidden = !highlights;
    indexCount.textContent = `· ${highlights} highlight${highlights === 1 ? '' : 's'}${notes ? `, ${notes} note${notes === 1 ? '' : 's'}` : ''}`;
  }
  function scrollToMark(id){
    const mark = marks[id];
    const box = scrollBoxOf(views[mark.view]);
    const top = mark.el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - box.clientHeight * 0.3;
    if (typeof box.scrollTo === 'function') box.scrollTo({ top: Math.max(0, top), behavior: reduceMotion ? 'auto' : 'smooth' });
    else box.scrollTop = Math.max(0, top);
  }
  function placeMark(id, movePage){
    const mark = marks[id];
    if (!mark) return;
    mark.on = true;
    mark.el.classList.add('is-on');
    if (mark.view === activeTab) { flash(mark.el, 'is-new', 800); if (movePage) scrollToMark(id); }
    else tabButton(mark.view).classList.add('has-new');
    renderIndex();
  }
  function placeNote(id){
    const mark = marks[id];
    if (!mark || !mark.note) return;
    mark.noteOn = true;
    mark.note.classList.add('is-on');
    if (mark.view === activeTab) flash(mark.note, 'is-new', 500);
    renderIndex();
  }
  function setActiveMark(id){
    citeButtons.forEach((button) => button.classList.toggle('is-active', button.dataset.demoCite === String(id)));
    indexRows.forEach((row) => row.classList.toggle('is-active', row.dataset.demoIndexRow === String(id)));
  }
  // A citation, a row of "On this page" or a source: its tab comes to the front and the page goes to the passage.
  function goToMark(id){
    const mark = marks[id];
    if (!mark || !mark.on) return;
    if (mark.view !== activeTab) setTab(mark.view);
    scrollToMark(id);
    flash(mark.el, 'is-pulsing', 1250);
    setActiveMark(id);
  }
  function linkMark(id, on){
    const mark = marks[id];
    if (!mark) return;
    mark.el.classList.toggle('is-linked', on);
    if (mark.note) mark.note.classList.toggle('is-linked', on);
    citeButtons.forEach((button) => { if (button.dataset.demoCite === String(id) && button.classList.contains('onhand-cite')) button.classList.toggle('is-linked', on); });
    indexRows.forEach((row) => { if (row.dataset.demoIndexRow === String(id)) row.classList.toggle('is-linked', on); });
  }

  // --- the panel ---
  const pin = () => { if (pinned) scroller.scrollTop = scroller.scrollHeight; };
  scroller.addEventListener('scroll', () => { pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48; }, { passive: true });
  function setBusy(on){
    busy = on;
    panel.classList.toggle('is-busy', on);
    sendButton.textContent = on ? 'Stop' : 'Ask';
    sendButton.classList.toggle('is-stop', on);
    sendButton.setAttribute('aria-label', on ? 'Stop: show the whole answer now' : 'Ask');
    showHint();
  }
  function setSuggestion(text){
    suggestion = text || '';
    input.placeholder = suggestion || PLACEHOLDER;
    panel.classList.toggle('has-suggestion', Boolean(suggestion) && !busy);
    showHint();
  }
  function showHint(){
    hint.textContent = busy ? HINTS.busy : suggestion && !input.value ? HINTS.suggestion : HINTS.idle;
    panel.classList.toggle('has-suggestion', Boolean(suggestion) && !busy);
  }
  function showNotice(kind){
    const spec = NOTICES[kind];
    notice.dataset.demoNoticeKind = kind;
    noticeTitle.textContent = spec.title;
    noticeText.textContent = spec.text;
    noticeCta.hidden = !spec.cta;
    noticeGo.hidden = !spec.go;
    noticeClose.textContent = spec.close;
    notice.hidden = false;
    pin();
  }
  const hideNotice = () => { notice.hidden = true; };
  const clock = (offsetMinutes) => {
    try { return new Date(Date.now() + offsetMinutes * 60000).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }); }
    catch { return ''; }
  };

  // The state a turn is in before anything of it has been written.
  function blankTurn(turn){
    turn.el.hidden = true;
    turn.progress.open = false;
    turn.steps.forEach((step) => { step.classList.remove('is-in', 'is-running'); one('.onhand-progress-status', step).textContent = 'Done'; });
    turn.units.forEach((unit) => unit.classList.remove('is-in'));
    turn.blocks.forEach((block) => block.classList.remove('is-started'));
    turn.after.classList.remove('is-in');
    turn.thinking.hidden = true;
    all('details', turn.after).forEach((details) => { details.open = false; });
  }
  // The state a turn ends in: every step done, the whole answer, its sources.
  function completeTurn(turn){
    turn.el.hidden = false;
    turn.steps.forEach((step) => {
      step.classList.add('is-in');
      step.classList.remove('is-running');
      one('.onhand-progress-status', step).textContent = 'Done';
      if (step.dataset.demoPlace) placeMark(step.dataset.demoPlace, false);
      if (step.dataset.demoAnnotate) placeNote(step.dataset.demoAnnotate);
    });
    turn.units.forEach(writeUnit);
    turn.thinking.hidden = true;
    cursor.remove();
    turn.progress.open = false;
    turn.summary.textContent = turn.summary.dataset.demoDone;
    turn.after.classList.add('is-in');
  }

  function reset(){
    run += 1;
    fast = false;
    flush();
    asked = 0;
    pinned = true;
    Object.keys(marks).forEach((id) => {
      const mark = marks[id];
      mark.on = false;
      mark.noteOn = false;
      mark.el.classList.remove('is-on', 'is-new', 'is-pulsing', 'is-linked');
      if (mark.note) mark.note.classList.remove('is-on', 'is-new', 'is-linked');
    });
    turns.forEach(blankTurn);
    cursor.remove();
    tabButtons.forEach((button) => button.classList.remove('has-new'));
    setActiveMark('');
    setTab('web');
    Object.keys(views).forEach((key) => { scrollBoxOf(views[key]).scrollTop = 0; });
    scroller.scrollTop = 0;
    titleEl.textContent = 'Current session';
    emptyEl.hidden = false;
    input.value = '';
    hideNotice();
    setBusy(false);
    setSuggestion(turns[0].question);
  }

  async function typeQuestion(text, id){
    input.value = '';
    showHint();
    for (let i = 1; i <= text.length; i += 1) {
      input.value = text.slice(0, i);
      input.scrollTop = input.scrollHeight;
      if (!(await pause(text[i - 1] === ' ' ? 30 : 16 + Math.random() * 20, id))) return false;
    }
    return pause(360, id);
  }

  // One prepared question, from the question box to the finished answer.
  async function playTurn(index, typed){
    const turn = turns[index];
    if (!turn || busy) return;
    const id = run;
    asked = index + 1;
    fast = false;
    hideNotice();
    setBusy(true);
    if (typed && !(await typeQuestion(turn.question, id))) return;
    input.value = '';
    suggestion = '';
    input.placeholder = PLACEHOLDER;
    showHint();
    emptyEl.hidden = true;
    blankTurn(turn);
    turn.el.hidden = false;
    all('[data-demo-time]', turn.el).forEach((time) => { time.textContent = clock(0) || time.textContent; });
    if (index === 0) titleEl.textContent = turn.question.replace(/[?.!]+$/, '');
    turn.progress.open = true;
    turn.summary.textContent = 'Working';
    pinned = true;
    pin();
    if (!(await pause(380, id))) return;

    let moved = false;   // the page goes to the first mark of an answer, once
    for (const step of turn.steps) {
      const label = step.lastElementChild.textContent;
      step.classList.add('is-in', 'is-running');
      one('.onhand-progress-status', step).textContent = 'Running';
      turn.summary.textContent = `Working · ${label}`;
      pin();
      if (!(await pause(step.dataset.demoPlace ? 620 : 520, id))) return;
      step.classList.remove('is-running');
      one('.onhand-progress-status', step).textContent = 'Done';
      if (step.dataset.demoPlace) {
        const here = marks[step.dataset.demoPlace].view === activeTab;
        placeMark(step.dataset.demoPlace, here && !moved && !fast);
        if (here) moved = true;
      }
      if (step.dataset.demoAnnotate) placeNote(step.dataset.demoAnnotate);
      pin();
    }
    turn.summary.textContent = 'Working · Writing answer';
    turn.thinking.hidden = false;
    turn.thinking.append(cursor);
    pin();
    if (!(await pause(560, id))) return;
    turn.thinking.hidden = true;
    for (const unit of turn.units) {
      writeUnit(unit);
      unit.after(cursor);
      pin();
      if (!(await pause(unit.matches('math') ? 220 : unit.matches('code, .reply-citations') ? 70 : 26, id))) return;
    }
    if (!(await pause(160, id))) return;
    completeTurn(turn);
    fast = false;
    setBusy(false);
    setSuggestion(turns[index + 1] ? turns[index + 1].question : '');
    if (index === 1) showNotice(activeTab === 'pdf' ? 'tabsFromPdf' : 'tabs');
    if (!turns[index + 1]) showNotice('end');
    pin();
  }

  // --- what the visitor does ---
  citeButtons.forEach((button) => {
    const id = button.dataset.demoCite;
    button.addEventListener('click', () => { goToMark(id); trackOnce(ONHAND_ANALYTICS.demoCitationEvent, { mark: id }); });
    button.addEventListener('mouseenter', () => linkMark(id, true));
    button.addEventListener('mouseleave', () => linkMark(id, false));
    button.addEventListener('focus', () => linkMark(id, true));
    button.addEventListener('blur', () => linkMark(id, false));
  });
  tabButtons.forEach((button, at) => {
    button.addEventListener('click', () => { setTab(button.dataset.demoTabButton); trackOnce(ONHAND_ANALYTICS.demoTabEvent, { tab: button.dataset.demoTabButton }); });
    button.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const next = tabButtons[(at + (event.key === 'ArrowRight' ? 1 : tabButtons.length - 1)) % tabButtons.length];
      setTab(next.dataset.demoTabButton);
      next.focus();
    });
  });
  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    // While an answer is being written the button reads Stop: here it brings the rest at once.
    if (busy) { fast = true; flush(); return; }
    const typed = input.value.trim();
    if (typed && typed !== suggestion) {
      input.value = '';
      showHint();
      showNotice('own');
      track(ONHAND_ANALYTICS.demoOwnQuestionEvent);
      return;
    }
    if (!turns[asked]) { input.value = ''; showNotice('end'); return; }
    track(ONHAND_ANALYTICS.demoAskEvent, { turn: asked + 1 });
    playTurn(asked, false);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); composer.requestSubmit(); }
    else if (event.key === 'Tab' && !event.shiftKey && suggestion && !input.value && !busy) { event.preventDefault(); input.value = suggestion; showHint(); }
    else if (event.key === 'Escape') input.blur();
  });
  input.addEventListener('input', showHint);
  noticeGo.addEventListener('click', () => { const spec = NOTICES[notice.dataset.demoNoticeKind]; hideNotice(); if (spec && spec.go) goToMark(spec.go); });
  noticeClose.addEventListener('click', () => { const spec = NOTICES[notice.dataset.demoNoticeKind]; hideNotice(); if (spec && spec.restart) start(); });
  noticeCta.addEventListener('click', () => track(ONHAND_ANALYTICS.demoInstallEvent, { after_turn: asked }));
  all('[data-demo-copy]').forEach((button) => {
    button.addEventListener('click', async () => {
      const text = one('[data-demo-response]', button.closest('[data-demo-turn]')).innerText.replace(/\n{3,}/g, '\n\n').trim();
      try { await navigator.clipboard.writeText(text); button.textContent = 'Copied'; }
      catch { button.textContent = 'Copy failed'; }
      window.setTimeout(() => { button.textContent = 'Copy'; }, 1400);
    });
  });
  document.querySelectorAll('[data-demo-replay]').forEach((button) => button.addEventListener('click', () => { track(ONHAND_ANALYTICS.demoReplayEvent); start(); }));

  // --- start: the page's markup is the finished first answer; from here the script plays it in ---
  function start(){
    reset();
    if (reduceMotion) {
      // No typing and no streaming: the first answer is simply there, and Ask brings the next one whole.
      asked = 1;
      emptyEl.hidden = true;
      titleEl.textContent = turns[0].question.replace(/[?.!]+$/, '');
      completeTurn(turns[0]);
      setSuggestion(turns[1].question);
      return;
    }
    playTurn(0, true);
  }
  turns.forEach(splitForWriting);
  demo.classList.add('is-armed');
  reset();
  if (reduceMotion) { start(); begun = true; }
  else if ('IntersectionObserver' in window) {
    // It starts once nearly all of it is in view, question box included, or once it
    // fills most of the window: on a phone it is taller than the screen.
    const seen = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (begun || !entry.isIntersecting) return;
      const windowHeight = entry.rootBounds ? entry.rootBounds.height : window.innerHeight;
      if (entry.intersectionRatio < 0.85 && entry.intersectionRect.height < windowHeight * 0.75) return;
      begun = true;
      seen.disconnect();
      start();
    }, { threshold: Array.from({ length: 21 }, (unused, step) => step / 20) });
    seen.observe(demo);
  } else { begun = true; start(); }
})();

// 2) Theme toggle: cycles light → dark → auto. Light is the default; "auto"
//    follows the OS. Persisted in localStorage.
(function(){
  const root = document.documentElement;
  const btn = document.querySelector('[data-theme-toggle]');

  function apply(mode){
    if (mode === 'light') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', mode);
    if (!btn) return;
    btn.setAttribute('data-mode', mode);
    btn.title = `Theme: ${mode}`;
  }

  let saved = 'light';
  try { saved = localStorage.getItem('onhand-theme') || 'light'; } catch {}
  apply(['light', 'dark', 'auto'].includes(saved) ? saved : 'light');
  if (!btn) return;

  btn.addEventListener('click', () => {
    const next = btn.getAttribute('data-mode') === 'light' ? 'dark'
              : btn.getAttribute('data-mode') === 'dark'  ? 'auto'
              : 'light';
    localStorage.setItem('onhand-theme', next);
    apply(next);
  });
})();

// 3) Live GitHub star count on the nav GitHub button.
(function(){
  const counters = document.querySelectorAll('[data-onhand-star-count]');
  if (!counters.length || typeof fetch !== 'function') return;
  const CACHE_KEY = 'onhand-github-stars';
  const CACHE_TTL_MS = 60 * 60 * 1000;
  const repoPath = ONHAND_RELEASE.repo.replace(/^https?:\/\/github\.com\//i, '');

  function formatStars(count){
    if (!Number.isFinite(count) || count < 0) return '';
    if (count >= 10000) return `${Math.round(count / 1000)}k`;
    if (count >= 1000) return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`;
    return String(count);
  }

  function render(count){
    const label = formatStars(count);
    if (!label) return;
    counters.forEach((node) => {
      const value = node.querySelector('[data-onhand-star-value]');
      if (value) value.textContent = label;
      node.hidden = false;
    });
  }

  function readCache(){
    try {
      const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (raw && typeof raw.count === 'number' && Date.now() - raw.at < CACHE_TTL_MS) return raw.count;
    } catch {}
    return null;
  }

  const cached = readCache();
  if (cached !== null) {
    render(cached);
    return;
  }
  fetch(`https://api.github.com/repos/${repoPath}`, { headers: { Accept: 'application/vnd.github+json' } })
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      const count = Number(data && data.stargazers_count);
      if (!Number.isFinite(count)) return;
      try { localStorage.setItem(CACHE_KEY, JSON.stringify({ count, at: Date.now() })); } catch {}
      render(count);
    })
    .catch(() => {});
})();

// 4) Demo video: the page shows YouTube's preview image and loads the player
//    (youtube-nocookie.com) only when someone presses play. Modified clicks
//    fall through to the YouTube link.
(function(){
  document.querySelectorAll('[data-onhand-video]').forEach((link) => {
    link.setAttribute('data-onhand-analytics-event', ONHAND_ANALYTICS.demoVideoEvent);
    link.addEventListener('click', (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const id = link.getAttribute('data-onhand-video');
      const iframe = document.createElement('iframe');
      iframe.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1&rel=0`;
      iframe.title = link.getAttribute('data-onhand-video-title') || 'Onhand demo video';
      iframe.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
      iframe.allowFullscreen = true;
      iframe.referrerPolicy = 'strict-origin-when-cross-origin';
      link.replaceWith(iframe);
      iframe.focus();
      const eventName = ONHAND_ANALYTICS.demoVideoEvent;
      if (typeof window.gtag === 'function') {
        window.gtag('event', eventName, { event_category: 'video', event_label: id, video_id: id, transport_type: 'beacon' });
      }
      if (window.umami && typeof window.umami.track === 'function') {
        window.umami.track(eventName, { video_id: id });
      }
    });
  });
})();
