// quick-ask-suite: portable
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSessionSearch, plainText } = require('../src/quick-ask/session-search');

const user = (text, rest) => ({ role: 'user', text, ...rest });
const answer = (text, rest) => ({ role: 'assistant', text, ...rest });
// As Obsidian's prepareSimpleSearch() (checked in 1.13.7): every word has to
// occur, in any order and case, and the places of all of them are returned.
function prepareSimpleSearch(query) {
  const words = query.toLowerCase().split(' ').filter(Boolean);
  return text => {
    const matches = [], lower = text.toLowerCase();
    for (const word of words) {
      if (!lower.includes(word)) return null;
      for (let at = -1; (at = lower.indexOf(word, at)) >= 0; at += word.length + 1) matches.push([at, at + word.length]);
    }
    return { score: 0, matches: matches.sort((a, b) => a[0] - b[0]) };
  };
}
const search = (messages, query) => createSessionSearch().search(messages, prepareSimpleSearch(query));

test('answers are searched as they read, not as Markdown', () => {
  for (const [markdown, text] of [
    ['**注意力**机制', '注意力机制'],
    ['*a* and ***b*** and ~~c~~ and ==d==', 'a and b and c and d'],
    ['_soft_ but snake_case_name', 'soft but snake_case_name'],
    ['see [the paper](https://example.com/a_b) or [[notes/a.md|note A]] or [[b.md]]', 'see the paper or note A or b.md'],
    ['![[figure.png]]![alt](x.png)text', 'text'],
    ['## Heading', 'Heading'],
    ['> [!note] Title\n> quoted', ' Title\nquoted'],
    ['- item\n- [ ] task', 'item\ntask'],
    ['before<!-- hidden -->after<br>', 'beforeafter'],
    ['1 \\* 2', '1 * 2'],
    ['2 * 3 * 4', '2 * 3 * 4'],
  ]) assert.equal(plainText(markdown), text, markdown);
  assert.equal(plainText('| a | b |\n| --- | :-: |\n| c | d |').replace(/\s+/g, ' ').trim(), 'a b c d');
});

test('code and formulas keep their own characters', () => {
  assert.equal(plainText('call `a_b(*args)` here'), 'call a_b(*args) here');
  assert.equal(plainText('``a ` b``'), 'a ` b');
  assert.equal(plainText('```js\nconst x = a * b; // **no**\n# hash\n```\n**after**'), 'const x = a * b; // **no**\n# hash\n\nafter');
  assert.equal(plainText('```js\nlet open = <T>_x_;'), 'let open = <T>_x_;', 'a fence still being written');
  assert.equal(plainText('energy $E_{*} = m_*$ and $$a_*b_*$$'), 'energy $E_{*} = m_*$ and $$a_*b_*$$');
});

test('each question gives one result, with the question as title and the answer to go to', () => {
  const messages = [
    user('什么是熵？'), { kind: 'process', id: 't1' }, answer('**熵**是无序程度的度量。熵越大越无序。'),
    user('换个话题'), answer('好的。'),
    { kind: 'compaction' }, user('熵和信息量有什么关系？'), answer('两者成正比。'),
  ];
  const results = search(messages, '熵');
  assert.deepEqual(results.map(({ turn, count, title }) => ({ turn, count, title })), [
    { turn: 0, count: 3, title: '什么是熵？' },
    { turn: 2, count: 1, title: null },
  ]);
  assert.equal(results[0].entry, messages[2]);
  assert.deepEqual(results[0].excerpt, { text: '熵是无序程度的度量。熵越大越无序。', matches: [[0, 1], [10, 11]], offset: 0, cut: false });
  assert.equal(results[1].entry, messages[6], 'only the question matches, so it is the one to show');
  assert.deepEqual(search(messages, '没有的词'), []);
  assert.deepEqual(search(messages, '越大 度量').map(result => result.turn), [0], 'all words, in any order');
  assert.deepEqual(search(messages, '度量 信息量'), []);
});

test('words side by side are one place, also across a line break', () => {
  const [result] = search([user('q'), answer('The **attention**\nmechanism. A mechanism of attention.')], 'attention mechanism');
  assert.equal(result.count, 3);
  assert.deepEqual(result.excerpt.matches[0], [4, 23]);
});

test('an answer written in several parts leads to its first matching part', () => {
  const messages = [user('q'), answer('first'), answer('the term'), answer('the term again')];
  const [result, ...others] = search(messages, 'term');
  assert.equal(others.length, 0);
  assert.equal(result.entry, messages[2]);
  assert.equal(result.count, 2);
});

test('text the reader never sees as the message is not searched', () => {
  const messages = [user('q', { selections: [{ text: 'quoted needle' }] }),
    { kind: 'process', id: 't', steps: [{ kind: 'reasoning', text: 'needle' }] },
    answer('plain', { reasoning: 'needle', displayText: 'plain [1](https://example.com/needle)' })];
  assert.deepEqual(search(messages, 'needle'), []);
  assert.equal(search([answer('', { refusalExplanation: 'declined' })], 'declined').length, 1);
});

test('a question without text is named after what it quoted', () => {
  assert.equal(search([user('', { selections: [{ text: 'a quote' }] }), answer('hit')], 'hit')[0].title, 'a quote');
  assert.equal(search([user('', { images: ['a.png'] }), answer('hit')], 'hit')[0].title, null);
});

test('an excerpt surrounds the first match, points at it and never holds half a character', () => {
  for (const lead of ['', 'a']) {
    const [{ excerpt }] = search([user('q'), answer(lead + '😀'.repeat(200) + 'needle' + lead + '😀'.repeat(200))], 'needle');
    const [from, to] = excerpt.matches[0];
    assert.equal(excerpt.text.slice(from + excerpt.offset, to + excerpt.offset), 'needle');
    assert.ok(excerpt.text.isWellFormed() && excerpt.cut && excerpt.text.length < 200);
  }
});

test('a long conversation is searched quickly, also with unclosed markup', () => {
  const messages = Array.from({ length: 400 }, (_, i) => [user('q' + i),
    answer(('**bold** text with `code` and $x_1$, [[ ![ < $ ` * _ \n').repeat(120) + 'needle')]).flat();
  const { search: run } = createSessionSearch();
  const needle = prepareSimpleSearch('needle');
  const start = performance.now();
  assert.equal(run(messages, needle).length, 400);
  const first = performance.now() - start;
  const again = performance.now();
  run(messages, needle);
  console.log(`first ${Math.round(first)} ms, again ${Math.round(performance.now() - again)} ms, ${messages.reduce((n, m) => n + m.text.length, 0)} characters`);
  assert.ok(first < 5000);
});
