const assert = require('node:assert/strict');
const {makeQueue, rate} = require('../static/session.js');
const cards = [{id:'1'}, {id:'2'}];
let p = rate({}, '1', 'wrong');
assert.deepEqual(makeQueue(cards, p, true, false), ['1']);
p = rate(p, '1', 'easy');
assert.deepEqual(makeQueue(cards, p, true, false), []);
assert.equal(p['1'].seen, 2);
assert.equal(p['1'].misses, 1);
assert.equal(p['1'].got, 1);
assert.deepEqual(makeQueue(cards, p, false, false), ['1','2']);
assert.deepEqual(makeQueue([{id:'1'}], {}, false, true), ['1']);
for (let i = 0; i < 100; i++) assert.deepEqual(makeQueue(cards, p, false, true).sort(), ['1','2']);
console.log('Session tests passed');
const {validState} = require('../static/validation.js');
const state = {decks:[{key:'a', deck:'a', cards:[{id:'1', front:'Q', back:'A'}]}], active:'a', progress:{a:p}, settings:{shuffle:true, missed:false, topic:''}, session:{active:'a', queue:['1'], position:0, round:1}};
assert.equal(validState(state), true);
for (const patch of [{round:'<img src=x onerror=alert(1)>'}, {position:2}, {queue:['1','1']}, {queue:['missing']}]) assert.equal(validState({...state, session:{...state.session,...patch}}), false);
assert.equal(validState({...state, progress:{a:{'1':{seen:-1, misses:0, got:0, last:'got'}}}}), false);
console.log('Backup validation tests passed');
const {validDeck} = require('../static/validation.js');
const baseDeck = state.decks[0];
for (const field of ['topic','source','source_deck']) assert.equal(validDeck({...baseDeck,cards:[{...baseDeck.cards[0],[field]:{toString:null}}]}),false);
for (const tags of [null,'tag',['one','two']]) assert.equal(validDeck({...baseDeck,cards:[{...baseDeck.cards[0],tags}]}),true);
assert.equal(validDeck({...baseDeck,cards:[{...baseDeck.cards[0],tags:[null]}]}),false);
assert.equal(validDeck({...baseDeck,warnings:'not an array'}),false);
assert.equal(validState({decks:[],active:null,progress:{},settings:state.settings,session:null}),true);
assert.equal(validState({decks:[],active:null,progress:{},settings:state.settings,session:{active:null,queue:[],position:0,round:1}}),false);
console.log('Metadata and empty-state validation tests passed');
const namedProgress = rate({}, 'toString', 'wrong');
assert.equal(namedProgress.toString.seen,1);
assert.deepEqual(makeQueue([{id:'toString'}], {}, true, false),[]);
assert.deepEqual(makeQueue([{id:'toString'}], namedProgress, true, false),['toString']);
console.log('Prototype-named card ID tests passed');
const {filteredCards,tagsFor} = require('../static/session.js');
const filterCards = [
  {id:'a',topic:'Ruby',tags:'code basics',source_deck:'Programming::Ruby'},
  {id:'b',topic:'Ruby',tags:['code','advanced'],source_deck:'Programming::Ruby::Objects'},
  {id:'c',topic:'JavaScript',tags:'code',source_deck:'Programming::JavaScript'},
  {id:'d',topic:'Ruby',tags:'code',source_deck:'Programming::Rubylike'},
  {id:'e',topic:'Ruby'},
];
assert.deepEqual(filteredCards(filterCards,{topic:'Ruby',tag:'code',subdeck:'Programming::Ruby'}).map(c=>c.id),['a','b']);
assert.deepEqual(filteredCards(filterCards,{subdeck:'Programming'}).map(c=>c.id),['a','b','c','d']);
assert.deepEqual(filteredCards(filterCards,{tag:'cod'}),[]);
assert.deepEqual(tagsFor(filterCards[1]),['code','advanced']);
assert.deepEqual(tagsFor(filterCards[4]),[]);
assert.deepEqual(makeQueue(filteredCards(filterCards,{subdeck:'Programming::Ruby'}),{b:{seen:1,misses:1,got:0,last:'again'}},true,false),['b']);
console.log('Composed topic, tag, subdeck, and missed filter tests passed');

const {advance} = require('../static/session.js');
function practice(size, settings = {missed:false, shuffle:false}) {
  const cards = Array.from({length:size}, (_, i) => ({id:String(i)}));
  let progress = {}, session = {queue:cards.map(c => c.id), position:0, round:1};
  return {
    current: () => session.queue[session.position],
    session: () => session,
    grade(rating) {
      const id = session.queue[session.position];
      progress = rate(progress, id, rating);
      session = advance(session, rating, cards, progress, settings);
      assert.equal(new Set(session.queue).size, session.queue.length);
      assert.ok(session.queue.length <= size);
      assert.ok(session.queue.length ? session.position < session.queue.length : session.position === 0);
    }
  };
}
for (const [rating, gap] of [['wrong',3], ['hard',6]]) {
  for (const size of [1,2,4,7,10]) {
    for (const start of [0, size - 1]) {
      const run = practice(size);
      for (let i = 0; i < start; i++) run.grade('medium');
      const first = run.current();
      run.grade(rating);
      for (let i = 0; i < Math.min(gap, size - 1); i++) {
        assert.notEqual(run.current(), first);
        run.grade('medium');
      }
      assert.equal(run.current(), first);
    }
  }
}
const pressure = practice(7);
for (let i = 0; i < 100; i++) {
  const before = pressure.current();
  pressure.grade(i % 2 ? 'wrong' : 'hard');
  assert.notEqual(pressure.current(), before);
}
const roundRun = practice(3);
roundRun.grade('medium');
roundRun.grade('easy');
assert.equal(roundRun.current(),'2');
assert.equal(roundRun.session().round,1);
roundRun.grade('medium');
assert.equal(roundRun.current(),'0');
assert.equal(roundRun.session().round,2);
assert.deepEqual(roundRun.session().queue,['0','2']);
roundRun.grade('easy');
roundRun.grade('easy');
assert.deepEqual(roundRun.session().queue,[]);

const legacy = {seen:5, misses:2, got:3, last:'again'};
const migrated = rate({'1':legacy}, '1', 'hard')['1'];
const withCard = c => ({...state, progress:{a:{'1':c}}});
assert.equal(validState(withCard(legacy)),true);
assert.equal(validState(withCard(migrated)),true);
assert.equal(migrated.legacyLast,'again');
assert.equal(migrated.seen,6);
assert.equal(migrated.got,4);
assert.deepEqual(migrated.events.map(e => e.rating),['hard']);
for (const c of [
  {...migrated, events:null}, {...migrated, events:[]}, {...migrated,last:'medium'},
  {...migrated, events:[null]}, {...migrated, events:[{rating:'hard',timestamp:'2026-02-30T12:00:00.000Z'}]},
  {...migrated, events:[{rating:'hard',timestamp:1}]}, {...migrated, events:[{...migrated.events[0],rating:'got'}]},
  {...migrated, misses:6,got:0}, {...migrated,legacyLast:'medium'}
]) assert.equal(validState(withCard(c)),false);
for (const rating of ['hard','medium','easy']) {
  assert.deepEqual(makeQueue(cards,rate({'1':legacy},'1',rating),true,false),[]);
}
for (const patch of [{setAside:['1']},{setAside:['absent']},{retries:[{id:'1',remaining:7}]},
  {retries:[{id:'1',remaining:1},{id:'1',remaining:2}]}]) {
  assert.equal(validState({...state,session:{...state.session,...patch}}),false);
}
console.log('Cram priority, legacy history and event validation tests passed');
