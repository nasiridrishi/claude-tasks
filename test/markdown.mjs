// Checks for the page's Markdown renderer: what it supports, and that task text cannot inject HTML or unsafe links.
// Needs no server or browser: run with "node test/markdown.mjs".
import { readFileSync } from 'node:fs';

const failed = [];
let passed = 0;
function check(name, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) passed++;
  else failed.push(name + ': got ' + JSON.stringify(got) + ', wanted ' + JSON.stringify(want));
}

// A small stand-in for the DOM. Text nodes are escaped when serialised, as a browser would show them.
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
class Text { constructor(s) { this.data = String(s); } html() { return esc(this.data); } }
class El {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this.listeners = {}; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  set className(v) { this.attrs.class = v; }
  get className() { return this.attrs.class || ''; }
  set textContent(v) { this.children = [new Text(v)]; }
  set innerHTML(v) { throw new Error('innerHTML was set'); }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  append(...nodes) { nodes.forEach((n) => { if (n != null) this.children.push(typeof n === 'string' ? new Text(n) : n); }); }
  get firstChild() { return this.children[0]; }
  get lastChild() { return this.children[this.children.length - 1]; }
  html() {
    const attrs = Object.keys(this.attrs).map((k) => ' ' + k + '="' + esc(this.attrs[k]) + '"').join('');
    return '<' + this.tag + attrs + '>' + this.children.map((c) => c.html()).join('') + '</' + this.tag + '>';
  }
}
globalThis.document = { createElement: (tag) => new El(tag) };

// The page's own h() and Markdown block, taken from the page source.
const page = readFileSync(new URL('../src/app.html', import.meta.url), 'utf8');
function slice(from, to) {
  const a = page.indexOf(from), b = page.indexOf(to, a);
  if (a < 0 || b < a) throw new Error(JSON.stringify(from) + ' is missing from src/app.html');
  return page.slice(a, b);
}
const tasks = { 'AXO-17': { id: 'AXO-17', title: 'Known task', status: 'todo' } };
const make = new Function('S', 'find', 'findDoc', 'show', 'openDoc', 'statusIcon', 'docIcon', 'line', 'blocked', 'closeSheet',
  slice('  function h(tag, attrs) {', '  function svg(') + slice('// markdown:start', '// markdown:end') + '\nreturn md;');
const md = make({ view: 'list' }, (id) => tasks[id] || null, () => null, () => {}, () => {}, () => new El('svg'), () => new El('svg'), () => new El('svg'), () => false, () => {});
const html = (src) => md(src).html().replace(/^<div class="md">|<\/div>$/g, '');

// What agents write in task descriptions and comments.
check('bold and inline code', html('**What:** pin `1.0.0` in `ui/`'), '<p><strong>What:</strong> pin <code>1.0.0</code> in <code>ui/</code></p>');
check('a single newline stays inside the paragraph', html('line one\nline two'), '<p>line one\nline two</p>');
check('a blank line starts a new paragraph', html('one\n\ntwo'), '<p>one</p><p>two</p>');
check('bullet list', html('- a\n- b'), '<ul><li>a</li><li>b</li></ul>');
check('numbered list', html('1. a\n2. b'), '<ol><li>a</li><li>b</li></ol>');
check('a list right after a paragraph line', html('**Blocked on:**\n- review'), '<p><strong>Blocked on:</strong></p><ul><li>review</li></ul>');
check('code block keeps its text as written', html('```\nif (a < b) **x**\n```'), '<pre><code>if (a &lt; b) **x**</code></pre>');
check('heading', html('## Plan'), '<h4 class="mh mh2">Plan</h4>');
check('blockquote', html('> quoted'), '<blockquote><div class="md"><p>quoted</p></div></blockquote>');
check('italic', html('*soon*'), '<p><em>soon</em></p>');
check('a class for the place it is shown', md('x', 'desc').attrs.class, 'md desc');
check('a known task id becomes a button', /^<p>see <button type="button" class="ref" title="Known task">/.test(html('see AXO-17')), true);
check('an unknown task id stays text', html('see ZZZ-9'), '<p>see ZZZ-9</p>');

// Links: only web and mail addresses, always in a new tab without the opener.
const A = (href, text) => '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + text + '</a>';
check('https link', html('[docs](https://example.com/a)'), '<p>' + A('https://example.com/a', 'docs') + '</p>');
check('http link', html('[docs](http://example.com)'), '<p>' + A('http://example.com', 'docs') + '</p>');
check('mailto link', html('[mail](mailto:a@example.com)'), '<p>' + A('mailto:a@example.com', 'mail') + '</p>');
check('a bare web address', html('at https://example.com/x.'), '<p>at ' + A('https://example.com/x', 'https://example.com/x') + '.</p>');
check('javascript link stays text', html('[x](javascript:alert(1))'), '<p>[x](javascript:alert(1))</p>');
check('data link stays text', html('[x](data:text/html,hi)'), '<p>[x](data:text/html,hi)</p>');
check('relative link stays text', html('[x](/api/tasks)'), '<p>[x](/api/tasks)</p>');

// Raw HTML is shown as text, never parsed.
check('a script tag is text', html('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
check('an image tag inside bold is text', html('**<img src=x onerror=alert(1)>**'), '<p><strong>&lt;img src=x onerror=alert(1)&gt;</strong></p>');
check('a quote in a link text cannot leave the attribute', html('[a" onmouseover="x](https://e.com/")'), '<p>' + A('https://e.com/&quot;', 'a&quot; onmouseover=&quot;x') + '</p>');
check('html entities are not decoded', html('&lt;b&gt;'), '<p>&amp;lt;b&amp;gt;</p>');
check('nothing in the block sets innerHTML', /innerHTML|insertAdjacentHTML|outerHTML/.test(slice('// markdown:start', '// markdown:end')), false);

console.log(JSON.stringify({ ok: failed.length === 0, passed, failed }, null, 2));
process.exit(failed.length ? 1 : 0);
