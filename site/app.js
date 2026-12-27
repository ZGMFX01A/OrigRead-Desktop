'use strict';

const $ = (selector, scope = document) => scope.querySelector(selector);
const $$ = (selector, scope = document) => [...scope.querySelectorAll(selector)];
const page = document.documentElement;
const english = page.lang === 'en';
const say = (zh, en) => english ? en : zh;
const asset = path => (english ? '../assets/' : 'assets/') + path;
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const mobile = matchMedia('(max-width: 720px)');
const github = 'https://github.com/ZGMFX01A/OrigRead-Desktop';
const latest = github + '/releases/latest';

function label(element, value) {
  element.setAttribute('aria-label', value);
  element.title = value;
}

function setPressed(element, value) {
  element.setAttribute('aria-pressed', String(value));
}

const themeToggle = $('#theme-toggle');
function updateTheme(theme) {
  page.dataset.theme = theme;
  const light = theme === 'light';
  $('use', themeToggle).setAttribute('href', light ? '#i-moon' : '#i-sun');
  label(themeToggle, light ? say('切换至护眼墨黑', 'Switch to ink dark') : say('切换至纸感暖白', 'Switch to warm paper'));
}
updateTheme(page.dataset.theme);
themeToggle.addEventListener('click', () => {
  const theme = page.dataset.theme === 'light' ? 'dark' : 'light';
  updateTheme(theme);
  try { localStorage.setItem('origread-desktop-theme', theme); } catch { /* Theme still works in this tab. */ }
});
const language = $('#language-toggle');
language.addEventListener('click', () => {
  const url = new URL(language.href);
  url.search = location.search;
  url.hash = location.hash;
  language.href = url;
});

const articles = [
  {
    title: ['当城市的图书馆，亮到更晚', 'When the library stays open later'],
    source: ['城市观察', 'City Journal'],
    minutes: 6,
    deck: ['开放到晚上十点，只是把关门时间往后拨了两格吗？对很多读者来说，这意味着一整段从未属于自己的安静时间。', 'Is closing at ten just a two-hour shift? For many readers, it makes room for a stretch of quiet time they never had.'],
    paragraphs: [
      ['傍晚的通勤人潮退去，阅览室的桌灯接连亮起。有人下班后来看几页书，也有人只是需要一张不必消费就能坐下来的椅子。', 'As the evening rush recedes, desk lamps come on in the reading room. Some people stop by to read a few pages after work. Others just need a seat that does not come with a bill.'],
      ['延长开放时间的意义，是让白天没有空走进图书馆的人，也能在下班后找到一处免费的、安静的公共空间。', 'The point of longer opening hours is to give people who cannot visit during the day a free, quiet public place to go after work.'],
      ['试点的使用情况，还需要放到不同街区继续观察。能不能走到这里，公共交通、照明和动线也很重要。', 'The pilot still needs to be observed across different neighborhoods. Transit, lighting and access also shape who can get here.']
    ],
    summary: ['延长开放为白天无暇到访的读者提供了免费而安静的公共空间。', 'Longer library hours give people who cannot visit during the day a free and quiet public space.']
  },
  {
    title: ['延长开放之后，谁来守护夜读？', 'Longer hours. But who keeps the lights on?'],
    source: ['另一种声音', 'Another View'],
    minutes: 4,
    deck: ['夜读值得支持。要让这盏灯长久亮下去，还得问问排班表和经费账本。', 'Late-night reading deserves support. Keeping the lights on means looking at the staffing rota and the budget.'],
    paragraphs: [
      ['新开放的时段里，咨询、借还和清洁仍需要有人负责。对读者来说多出来的两个小时，对值班人员来说是工作时间的重新分配。', 'Queries, loans and cleaning still need attention during the new hours. Two extra hours for readers mean rearranged working time for staff.'],
      ['如果新增的人力和运营经费没有长期保障，延时开放可能只是一场短期试点，不能成为每周都能依靠的公共服务。', 'Without lasting support for extra staffing and operating costs, longer hours may remain a short pilot instead of a public service people can count on every week.'],
      ['夜间到访记录可以告诉我们需求有多大，值班人员的反馈则能帮助判断安排是否可持续。两者都应该纳入试点评估。', 'Evening visits can tell us how much demand there is. Staff feedback helps judge whether the arrangements are sustainable. Both belong in the pilot evaluation.']
    ],
    summary: ['延时开放能否成为稳定服务，取决于新增长期人力和运营经费。', 'Whether extended hours can become a reliable service depends on lasting staffing and budget support.']
  }
];
const localeIndex = english ? 1 : 0;
const local = pair => pair[localeIndex];
const translated = pair => pair[1 - localeIndex];
const desk = $('#demo-window');
const workspace = $('.workspace');
const split = $('.reading-split');
const reader = $('.reader-pane');
const assistant = $('.ai-pane');
const divider = $('#panel-divider');
const scroll = $('#article-scroll');
const demoArticle = $('#demo-article');
const params = new URLSearchParams(location.search);
let current = params.get('article') === '2' ? 1 : 0;
let highlighted = false;
let bilingual = false;
let leftDock = false;
let focused = false;

function node(tag, className, content) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (content) element.textContent = content;
  return element;
}

function renderArticle() {
  const article = articles[current];
  const byline = node('p', 'article-byline', local(article.source) + say(' · 示例报道 · ', ' · Sample report · ') + article.minutes + say(' 分钟', ' min'));
  const title = node('h2', '', local(article.title));
  const deck = node('p', 'article-deck', local(article.deck));
  const art = node('img', 'article-art');
  art.src = asset('reading-room.svg');
  art.width = 720;
  art.height = 160;
  art.alt = '';
  const paragraphs = article.paragraphs.map((pair, index) => {
    const evidence = index === 1;
    const section = node('div', 'article-paragraph' + (evidence ? ' article-evidence' : ''));
    const primary = node('p', '', local(pair));
    if (evidence) {
      primary.append(' ', node('span', 'inline-ref', '[' + (current + 1) + ']'));
      section.classList.toggle('highlight', highlighted);
    }
    section.append(primary);
    if (bilingual) {
      const translation = node('p', '', translated(pair));
      translation.lang = english ? 'zh-CN' : 'en';
      section.append(translation);
    }
    return section;
  });
  demoArticle.replaceChildren(byline, title, deck, art, ...paragraphs);
  for (const button of $$('[data-article]', desk)) {
    const active = Number(button.dataset.article) === current;
    button.classList.toggle(button.classList.contains('article-item') ? 'selected' : 'active', active);
    setPressed(button, active);
  }
  for (const button of $$('[data-citation]')) {
    setPressed(button, highlighted && Number(button.dataset.citation) === current);
  }
}

function showPane(pane) {
  workspace.dataset.mobilePane = pane;
  for (const button of $$('[data-pane]', desk)) {
    const selected = button.dataset.pane === pane;
    button.disabled = focused && button.dataset.pane === 'sources';
    button.classList.toggle('active', selected);
    setPressed(button, selected);
  }
}
function showEvidence() {
  const block = $('.article-evidence', demoArticle);
  const offset = block.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop - 25;
  scroll.scrollTo({ top: offset, behavior: motion.matches ? 'instant' : 'smooth' });
  if (mobile.matches) scroll.focus({ preventScroll: true });
}

function selectArticle(index, cite = false) {
  current = index;
  highlighted = cite;
  showPane('reader');
  renderArticle();
  if (cite) {
    showEvidence();
    $('#workbench-status').textContent = say('已定位引用 [' + (index + 1) + '] · 对话保留', 'Citation [' + (index + 1) + '] highlighted · conversation kept');
  } else {
    scroll.scrollTop = 0;
    defaultDeskStatus();
    if (mobile.matches && document.activeElement.closest('.source-pane')) scroll.focus({ preventScroll: true });
  }
}

function defaultDeskStatus() {
  $('#workbench-status').textContent = mobile.matches
    ? say('示例报道 · 在 AI 助手里点引用', 'Sample reports · follow a citation in Assistant')
    : say('示例报道 · 拖动分割线，找到舒服的阅读比例', 'Sample reports · drag the divider to find your balance');
}

function toggleFocus() {
  focused = !focused;
  workspace.classList.toggle('is-focused', focused);
  setPressed($('#focus-toggle'), focused);
  showPane(workspace.dataset.mobilePane === 'sources' ? 'reader' : workspace.dataset.mobilePane);
}
function toggleDock() {
  const panels = [reader, assistant];
  const conversation = $('.ai-conversation');
  const readerTop = scroll.scrollTop;
  const chatTop = conversation.scrollTop;
  const before = panels.map(panel => panel.getBoundingClientRect().left);
  leftDock = !leftDock;
  // Move the existing nodes, keeping the article and conversation state intact.
  if (leftDock) {
    reader.before(assistant, divider);
  } else {
    divider.before(reader);
    split.append(assistant);
  }
  scroll.scrollTop = readerTop;
  conversation.scrollTop = chatTop;
  const after = panels.map(panel => panel.getBoundingClientRect().left);
  panels.forEach((panel, index) => {
    if (!motion.matches) {
      panel.getAnimations().forEach(animation => animation.cancel());
      panel.animate([{ transform: 'translateX(' + (before[index] - after[index]) + 'px)' }, { transform: 'translateX(0)' }], {
        duration: 255, easing: 'cubic-bezier(.2,.75,.3,1)'
      });
    }
  });
  $('#dock-toggle').focus({ preventScroll: true });
  label($('#dock-toggle'), leftDock ? say('停靠到右侧', 'Dock on the right') : say('停靠到左侧', 'Dock on the left'));
}

$('#focus-toggle').addEventListener('click', toggleFocus);
$('#dock-toggle').addEventListener('click', toggleDock);
$('#width-toggle').addEventListener('click', event => {
  const narrow = workspace.classList.toggle('is-narrow');
  setPressed(event.currentTarget, narrow);
  label(event.currentTarget, narrow ? say('版心：窄，点击切回宽版', 'Width: narrow, switch to wide') : say('版心：宽，点击切到窄版', 'Width: wide, switch to narrow'));
  if (highlighted) showEvidence();
});
$('#bilingual-toggle').addEventListener('click', event => {
  const top = scroll.scrollTop;
  bilingual = !bilingual;
  setPressed(event.currentTarget, bilingual);
  renderArticle();
  if (highlighted) showEvidence();
  else scroll.scrollTop = top;
});
for (const button of $$('[data-pane]', desk)) button.addEventListener('click', () => showPane(button.dataset.pane));
for (const button of $$('[data-article]', desk)) button.addEventListener('click', () => selectArticle(Number(button.dataset.article)));
for (const button of $$('[data-citation]', desk)) button.addEventListener('click', () => selectArticle(Number(button.dataset.citation), true));

const MIN_WIDTH = 190;
function maxWidth() {
  return Math.max(MIN_WIDTH, Math.min(520, Math.floor(split.clientWidth * .55)));
}
function paintDivider() {
  const effective = Math.round(assistant.clientWidth);
  if (!effective || mobile.matches) return;
  divider.setAttribute('aria-valuemin', MIN_WIDTH);
  divider.setAttribute('aria-valuemax', maxWidth());
  divider.setAttribute('aria-valuenow', effective);
}
function resizeAi(width) {
  const bounded = Math.max(MIN_WIDTH, Math.min(maxWidth(), Math.round(width)));
  split.style.setProperty('--ai-size', bounded + 'px');
  divider.setAttribute('aria-valuenow', bounded);
}
let drag = null;
let resizeFrame = 0;
function paintDrag() {
  resizeFrame = 0;
  if (drag) resizeAi(drag.width + (drag.lastX - drag.x) * (leftDock ? 1 : -1));
}
divider.addEventListener('pointerdown', event => {
  if (event.button !== 0 || drag) return;
  drag = { id: event.pointerId, x: event.clientX, lastX: event.clientX, width: assistant.clientWidth };
  divider.setPointerCapture(event.pointerId);
  workspace.classList.add('is-resizing');
});
divider.addEventListener('pointermove', event => {
  if (drag?.id !== event.pointerId) return;
  drag.lastX = event.clientX;
  if (!resizeFrame) resizeFrame = requestAnimationFrame(paintDrag);
});
for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  divider.addEventListener(type, event => {
    if (drag?.id !== event.pointerId) return;
    if (resizeFrame) cancelAnimationFrame(resizeFrame);
    if (type === 'pointerup') drag.lastX = event.clientX;
    paintDrag();
    drag = null;
    workspace.classList.remove('is-resizing');
  });
}
divider.addEventListener('keydown', event => {
  const steps = { ArrowLeft: -1, ArrowRight: 1 };
  let width;
  if (event.key === 'Home') width = MIN_WIDTH;
  else if (event.key === 'End') width = maxWidth();
  else if (event.key in steps) width = assistant.clientWidth + steps[event.key] * (leftDock ? 1 : -1) * (event.shiftKey ? 32 : 16);
  else return;
  event.preventDefault();
  resizeAi(width);
});
new ResizeObserver(paintDivider).observe(assistant);

desk.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.target.matches('input,textarea,[contenteditable]')) return;
  const key = event.key.toLowerCase();
  if (key === 'j' || key === 'k') {
    event.preventDefault();
    const next = Math.min(articles.length - 1, Math.max(0, current + (key === 'j' ? 1 : -1)));
    if (next !== current) selectArticle(next);
  } else if (key === '[') {
    event.preventDefault();
    toggleFocus();
  } else if (!mobile.matches && (key === ',' || key === '.')) {
    event.preventDefault();
    if ((key === ',') !== leftDock) toggleDock();
  } else if (!mobile.matches && ['-', '+', '='].includes(key)) {
    event.preventDefault();
    resizeAi(assistant.clientWidth + (key === '-' ? -16 : 16));
  }
});

for (const [mode, button] of [['demo', $('#demo-view')], ['photo', $('#photo-view')]]) {
  button.addEventListener('click', () => {
    const demo = mode === 'demo';
    desk.hidden = !demo;
    $('#photo-window').hidden = demo;
    $('#demo-view').classList.toggle('active', demo);
    $('#photo-view').classList.toggle('active', !demo);
    setPressed($('#demo-view'), demo);
    setPressed($('#photo-view'), !demo);
    if (demo) paintDivider();
  });
}
mobile.addEventListener('change', () => { if (!highlighted) defaultDeskStatus(); });
renderArticle();
showPane('reader');
defaultDeskStatus();

const mdDialog = $('#markdown-dialog');
const mdPreview = $('#markdown-preview');
const copyStatus = $('#copy-status');

function originalUrl(index) {
  const original = new URL(say('https://zgmfx01a.github.io/OrigRead-Desktop/', 'https://zgmfx01a.github.io/OrigRead-Desktop/en/'));
  original.searchParams.set('article', index + 1);
  original.hash = 'workbench';
  return original.href;
}

function markdown() {
  const article = articles[current];
  return '# ' + local(article.title) + '\n\n'
    + say('[原文（示例报道）]', '[Original sample report]') + '(' + originalUrl(current) + ')\n\n'
    + article.paragraphs.map(local).join('\n\n') + '\n\n'
    + say('## 摘要', '## Summary') + '\n' + local(article.summary) + '\n\n'
    + say('## 译文', '## Translation') + '\n' + article.paragraphs.map(translated).join('\n\n');
}

async function copyMarkdown() {
  try {
    await navigator.clipboard.writeText(mdPreview.textContent);
    copyStatus.textContent = say('已复制，原文链接已保留。', 'Copied with the original link.');
  } catch {
    const range = document.createRange();
    range.selectNodeContents(mdPreview);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    mdPreview.focus();
    copyStatus.textContent = say('剪贴板不可用，已选中内容，可手动复制。', 'Clipboard unavailable. The text is selected for manual copying.');
  }
}
$('#markdown-button').addEventListener('click', () => {
  mdPreview.textContent = markdown();
  copyStatus.textContent = say('示例包含正文、摘要、译文和原文链接', 'Includes sample body, summary, translation and source link');
  mdDialog.showModal();
  void copyMarkdown();
});
$('#copy-markdown').addEventListener('click', copyMarkdown);

const imageDialog = $('#image-dialog');
for (const button of $$('[data-shot]')) {
  button.addEventListener('click', () => {
    const original = $('img', button);
    const expanded = $('#lightbox-image');
    expanded.src = original.currentSrc || original.src;
    expanded.alt = original.alt;
    $('#lightbox-caption').textContent = original.alt;
    imageDialog.showModal();
  });
}
for (const dialog of [mdDialog, imageDialog]) {
  $('.dialog-close', dialog).addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
}

const sourceData = {
  blog: {
    address: 'blog.example / journal',
    steps: ['hit', 'skip', 'skip', 'skip'],
    results: [[0, 97, 18, 'RSS / Atom']]
  },
  rsshub: {
    address: 'news.example / channels',
    steps: ['miss', 'hit', 'miss', 'hit'],
    results: [[1, 88, 24, 'RSSHub'], [3, 77, 12, say('网页规则', 'Page rule')]]
  },
  json: {
    address: 'editorial.example / stories',
    steps: ['miss', 'miss', 'hit', 'hit'],
    results: [[2, 92, 21, 'JSON / API'], [3, 79, 16, say('网页规则', 'Page rule')]]
  },
  dynamic: {
    address: 'bulletin.example / updates',
    steps: ['miss', 'miss', 'miss', 'hit'],
    results: [[3, 72, 8, say('浏览器渲染', 'Browser rendering')]]
  }
};
const steps = $$('.discovery-pipeline li');
const states = {
  idle: ['·', say('待检查', 'Waiting')],
  scanning: ['●', say('探测中', 'Checking')],
  hit: ['✓', say('发现候选', 'Candidate found')],
  miss: ['–', say('未发现', 'Not found')],
  skip: ['·', say('已找到 Feed，跳过', 'Feed found; skipped')]
};
const discoveryResult = $('#discovery-result');
let timer = 0;

function showStep(step, name) {
  step.dataset.state = name;
  $('.step-icon', step).textContent = states[name][0];
  $('small', step).textContent = states[name][1];
}

function simulate(key, animate) {
  clearTimeout(timer);
  const source = sourceData[key];
  $('#discovery-address').textContent = source.address;
  $$('[data-source]').forEach(button => {
    button.classList.toggle('active', button.dataset.source === key);
    setPressed(button, button.dataset.source === key);
  });
  function finish() {
    const results = source.results.slice().sort((a, b) => b[1] - a[1]);
    discoveryResult.replaceChildren(node('strong', '', say('候选 · 按质量排序', 'Candidates · ranked by quality')), ...results.map(([, score, count, name]) =>
      node('span', 'result-chip', name + ' · ' + score + '/100 · ' + count + say(' 篇', ' articles'))
    ));
    discoveryResult.setAttribute('aria-busy', 'false');
  }
  if (!animate || motion.matches) {
    steps.forEach((step, i) => showStep(step, source.steps[i]));
    finish();
    return;
  }
  discoveryResult.setAttribute('aria-busy', 'true');
  discoveryResult.textContent = say('检查文章数量、标题、链接和日期…', 'Checking article counts, titles, links and dates…');
  steps.forEach(step => showStep(step, 'idle'));
  let i = 0;
  function next() {
    if (i >= steps.length) { finish(); return; }
    if (source.steps[i] === 'skip') {
      showStep(steps[i], 'skip');
      i += 1;
      next();
      return;
    }
    showStep(steps[i], 'scanning');
    timer = setTimeout(() => {
      showStep(steps[i], source.steps[i]);
      i += 1;
      next();
    }, 155);
  }
  next();
}
for (const button of $$('[data-source]')) button.addEventListener('click', () => simulate(button.dataset.source, true));
simulate('blog', false);

const aiSwitch = $('#ai-switch');
const mcpOff = $('#mcp-off');
const mcpConfirm = $('#mcp-confirm');
const mcpResult = $('#mcp-result');
aiSwitch.addEventListener('click', () => {
  const enabled = aiSwitch.getAttribute('aria-checked') !== 'true';
  aiSwitch.setAttribute('aria-checked', String(enabled));
  mcpOff.hidden = enabled;
  mcpConfirm.hidden = !enabled;
  mcpResult.hidden = true;
});
for (const [id, allowed] of [['#mcp-allow', true], ['#mcp-deny', false]]) {
  $(id).addEventListener('click', () => {
    mcpConfirm.hidden = true;
    mcpResult.hidden = false;
    mcpResult.textContent = allowed ? say('已允许一次 · 演示未调用真实工具', 'Allowed once · no real tool was called') : say('已拒绝 · 工具未执行', 'Denied · no tool was run');
    aiSwitch.focus();
  });
}

const tts = $('#tts-demo');
let waveTimer = 0;
function playWave(playing) {
  clearTimeout(waveTimer);
  tts.parentElement.classList.toggle('playing', playing);
  setPressed(tts, playing);
  label(tts, playing ? say('停止 TTS 波形演示', 'Stop the TTS waveform demo') : say('播放 TTS 波形演示', 'Play the TTS waveform demo'));
  $('use', tts).setAttribute('href', playing ? '#i-stop' : '#i-play');
  if (playing) waveTimer = setTimeout(() => playWave(false), 4300);
}
tts.addEventListener('click', () => playWave(tts.getAttribute('aria-pressed') !== 'true'));
$('#font-toggle').addEventListener('click', event => {
  const sans = $('.type-specimen').classList.toggle('sans');
  setPressed(event.currentTarget, sans);
});
$('#line-height').addEventListener('input', event => {
  const value = Number(event.currentTarget.value).toFixed(2);
  $('.type-specimen').style.setProperty('--sample-leading', value);
  $('#line-height-value').value = value;
});

const platforms = {
  windows: { label: 'Windows', asset: 'exe' },
  macos: { label: 'macOS', asset: null, card: 'macos' },
  'macos-arm64': { label: 'macOS (Apple Silicon)', asset: 'mac-arm64', card: 'macos' },
  'macos-x64': { label: 'macOS (Intel)', asset: 'mac-x64', card: 'macos' },
  linux: { label: 'Linux', asset: 'AppImage' }
};
const assetTemplates = {
  exe: v => 'OrigRead-' + v + '-x64.exe',
  'mac-arm64': v => 'OrigRead-' + v + '-macOS-arm64.zip',
  'mac-x64': v => 'OrigRead-' + v + '-macOS-x64.zip',
  AppImage: v => 'OrigRead-' + v + '-x64.AppImage',
  deb: v => 'OrigRead-' + v + '-x64.deb'
};

async function detectPlatform() {
  const ua = navigator.userAgent;
  const platform = navigator.userAgentData?.platform || navigator.platform || '';
  if (/Android|iPhone|iPad|iPod|CrOS/i.test(ua) || (/Mac/i.test(platform) && navigator.maxTouchPoints > 1)) return null;
  const target = /Win/i.test(platform) ? 'windows' : /Mac/i.test(platform) ? 'macos' : /Linux/i.test(platform) ? 'linux' : null;
  if (!target) return null;
  if (target !== 'macos' && /aarch64|arm(?:v\d|64)|Windows Phone/i.test(ua + ' ' + platform)) return null;
  let arch = '';
  if (navigator.userAgentData?.getHighEntropyValues) {
    try {
      const { architecture, bitness } = await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness']);
      if (bitness === '32' || (target !== 'macos' && architecture === 'arm')) return null;
      arch = architecture || '';
    } catch { /* Basic OS detection is already available. */ }
  }
  if (target === 'macos') return arch === 'x86' ? 'macos-x64' : arch === 'arm' ? 'macos-arm64' : 'macos';
  return target;
}

function releaseAssets(release) {
  if (typeof release?.tag_name !== 'string' || !/^v\d+\.\d+\.\d+$/.test(release.tag_name) || !Array.isArray(release.assets)) return null;
  const version = release.tag_name.slice(1);
  const links = new Map();
  for (const [key, makeName] of Object.entries(assetTemplates)) {
    const name = makeName(version);
    const url = github + '/releases/download/' + release.tag_name + '/' + name;
    if (release.assets.some(item => item?.name === name && item.browser_download_url === url)) links.set(key, url);
  }
  return { version: release.tag_name, links };
}

async function loadRelease() {
  const visitor = await detectPlatform();
  const primary = $('#primary-download');
  const platform = platforms[visitor];
  const status = $('#release-status');
  const setPrimary = (title, url) => {
    $('span', primary).textContent = title;
    primary.href = url;
  };
  if (platform) $('[data-platform="' + (platform.card || visitor) + '"]').classList.add('recommended');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const response = await fetch('https://api.github.com/repos/ZGMFX01A/OrigRead-Desktop/releases/latest', {
      signal: controller.signal,
      headers: { Accept: 'application/vnd.github+json' }
    });
    if (!response.ok) throw new Error('Release metadata unavailable');
    const release = releaseAssets(await response.json());
    if (!release) throw new Error('Unexpected release metadata');
    $('[data-version]').textContent = release.version;
    for (const button of $$('[data-asset]')) button.href = release.links.get(button.dataset.asset) || latest;
    const recommended = platform?.asset ? release.links.get(platform.asset) : null;
    if (recommended) {
      const title = visitor === 'macos-arm64'
        ? say('下载 macOS (Apple Silicon)', 'Download for macOS (Apple Silicon)')
        : visitor === 'macos-x64'
          ? say('下载 macOS (Intel)', 'Download for macOS (Intel)')
          : say('下载 ' + platform.label + ' 版', 'Download for ' + platform.label);
      setPrimary(title, recommended);
    } else {
      setPrimary(say('查看下载选项', 'See download options'), '#download');
    }
    status.textContent = release.links.size === Object.keys(assetTemplates).length
      ? say('最新版本 ', 'Latest release ') + release.version
      : say('最新版本 ', 'Latest release ') + release.version + say(' · 未匹配的安装包请查看 GitHub Releases', ' · See GitHub Releases for unmatched installers');
  } catch {
    setPrimary(say('前往 GitHub 下载', 'Download on GitHub'), latest);
  } finally {
    clearTimeout(timeout);
  }
}
void loadRelease();
