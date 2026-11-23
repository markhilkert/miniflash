const assert = require('node:assert/strict');
global.marked = require('../static/vendor/marked.js');
global.hljs = require('../static/vendor/highlight.js');
require('../static/renderer.js');
const {markdown, highlighted} = CardRenderer;
assert.match(markdown('# Heading\n\n- item\n  - nested\n\n> quote'), /<h1>Heading<\/h1>/);
assert.match(markdown('- item\n  - nested'), /<ul>[\s\S]*<ul>/);
assert.match(markdown('a | b\n--- | ---\nx | y'), /<table>/);
assert.match(markdown('**bold** and *emphasis* [link](https://example.com)'), /<strong>bold<\/strong>/);
assert.match(markdown('```ruby\ndef greet(name)\n  puts "hello #{name}"\nend\n```'), /hljs-keyword/);
assert.match(markdown('`select(&:even?)`'), /hljs-symbol/);
assert.match(markdown('```javascript\nconst x = 42;\n```'), /hljs-keyword/);
assert.match(highlighted('<script>x</script>', 'not-a-language'), /&lt;script&gt;/);
assert.doesNotMatch(markdown('`<img src=x onerror=alert(1)>`'), /<img/);
const ruby = 'return "yes" if [1, 2, 3].count == 3 # three items';
const draftHtml = highlighted(ruby);
const fs = require('node:fs');
const theme = fs.readFileSync(require.resolve('../static/vendor/github-dark-editor.css'), 'utf8');
assert.equal(hljs.versionString, '11.11.1');
assert.match(theme, /Theme: GitHub Dark/);
const rules = [...theme.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
for (const [, selectors] of rules) {
  for (const selector of selectors.split(',')) assert.ok(selector.trim().startsWith('.draft-field '), selector);
}
assert.doesNotMatch(theme, /font(?:-weight|-style)?\s*:/);
assert.match(theme, /\.draft-field \.hljs\s*\{\s*color: #c9d1d9;\s*background: #0d1117;/);
for (const [category, token, color] of [
  ['number', '2', '#79c0ff'],
  ['string', '&quot;yes&quot;', '#a5d6ff'],
  ['keyword', 'return', '#ff7b72'],
  ['comment', '# three items', '#8b949e'],
]) {
  const className = 'hljs-' + category;
  assert.ok(draftHtml.includes(`<span class="${className}">${token}</span>`), category);
  const rule = rules.find(([, selectors]) => selectors.split(',').some(s => s.trim() === '.draft-field .' + className));
  assert.ok(rule, className);
  assert.ok(rule[2].includes('color: ' + color), category);
}
console.log('Vendored Markdown, Ruby token and theme checks passed');
