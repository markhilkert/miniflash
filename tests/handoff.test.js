const assert = require('node:assert/strict');
const Handoff = require('../static/handoff.js');
const {validState} = require('../static/validation.js');
function snapshot(front = 'Q', seen = 1) {
  return {decks:[{key:'same',deck:'Study',cards:[{id:'stable',front,back:'A'}]}],active:'same',progress:{same:{stable:{seen,got:seen,misses:0,last:'got'}}},settings:{topic:'',shuffle:false,missed:false},session:{active:'same',queue:['stable'],position:0,round:3}};
}
const local = snapshot('Local',2), remote = snapshot('Remote',4);
const originals = JSON.stringify([local,remote]);
const combined = Handoff.keepSnapshot(local,remote,'Laptop');
assert.equal(combined.decks.length,2);
assert.deepEqual(combined.decks[0],local.decks[0]);
assert.deepEqual(combined.progress.same,local.progress.same);
const imported = combined.decks[1];
assert.notEqual(imported.key,'same');
assert.equal(imported.cards[0].id,'stable');
assert.equal(imported.cards[0].front,'Remote');
assert.equal(combined.progress[imported.key].stable.got,4);
assert.equal(combined.progress.same.stable.got,2);
assert.equal(combined.active,imported.key);
assert.equal(combined.session.active,imported.key);
assert.deepEqual(combined.session.queue,['stable']);
assert.equal(combined.session.round,3);
assert.equal(combined.settings.tag,'');
assert.equal(combined.settings.subdeck,'');
assert.equal(JSON.stringify([local,remote]), originals);
combined.decks[0].cards[0].front = 'Mutated candidate';
assert.equal(local.decks[0].cards[0].front,'Local');
const first = Handoff.keepSnapshot(local,remote,'Laptop');
const second = Handoff.keepSnapshot(first,remote,'Laptop');
assert.equal(new Set(second.decks.map(deck => deck.key)).size,3);
assert.equal(new Set(second.decks.map(deck => deck.deck)).size,3);
assert.equal(validState(second),true);
const empty = {decks:[],active:null,progress:{},settings:{shuffle:true,missed:true,topic:''},session:null};
const untouched = Handoff.keepSnapshot(local,empty);
assert.deepEqual(untouched.decks,local.decks);
assert.deepEqual(untouched.progress,local.progress);
assert.deepEqual(untouched.session,local.session);
const replacement = Handoff.replace(local,remote);
assert.equal(replacement.decks.length,1);
assert.equal(replacement.decks[0].cards[0].front,'Remote');
replacement.decks[0].cards[0].front='Edit';
assert.equal(remote.decks[0].cards[0].front,'Remote');
const envelope = Handoff.makeBackup(remote,'Desktop');
assert.equal(envelope.format,'flash-me-backup-v1');
assert.equal(envelope.schema,1);
assert.equal(envelope.label,'Desktop');
assert.ok(Number.isFinite(Date.parse(envelope.exported_at)));
assert.deepEqual(Handoff.parseBackup(envelope),Handoff.parseBackup({format:'flash-me-backup-v1',state:remote}));
for (const patch of [{format:'other'},{schema:2},{label:{}},{exported_at:'invalid'}]) assert.throws(() => Handoff.parseBackup({...envelope,...patch}));
for (const progress of [
  {missing:{stable:{seen:1,got:1,misses:0,last:'got'}}},
  {same:{missing:{seen:1,got:1,misses:0,last:'got'}}},
  {same:{stable:{seen:2,got:1,misses:0,last:'got'}}},
  {same:{stable:{seen:0,got:0,misses:0,last:'got'}}},
  {same:{stable:{seen:1,got:1,misses:0,last:'again'}}},
]) {
  const invalid = {...remote,progress};
  assert.equal(validState(invalid),false);
  assert.throws(() => Handoff.keepSnapshot(local,invalid));
  assert.throws(() => Handoff.replace(local,invalid));
}
for (const settings of [{...remote.settings,tag:3},{...remote.settings,subdeck:[]}]) assert.equal(validState({...remote,settings}),false);
const multiple = structuredClone(remote);
multiple.decks.push({key:'second',deck:'Other',cards:[{id:'stable',front:'Second',back:'A'}]});
multiple.progress.second = {stable:{seen:1,misses:1,got:0,last:'again'}};
multiple.active='second';multiple.session={...multiple.session,active:'second'};
const multiResult=Handoff.keepSnapshot(local,multiple);
assert.equal(multiResult.decks.length,3);
assert.equal(multiResult.decks.find(deck=>deck.key===multiResult.active).deck,'Other · Imported snapshot');
assert.equal(multiResult.progress[multiResult.active].stable.last,'again');
console.log('Portable snapshot tests passed');
