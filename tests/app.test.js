const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function app(saved = null, failStorage = false, lunaPreference = null, renderText = text => ({textContent:text})) {
  const elements = new Map();
  const element = () => ({tagName:'DIV', hidden:false, disabled:false, value:'', checked:false, textContent:'', innerHTML:'', style:{}, children:[], get innerText(){return this.children.map(child=>child.textContent).join(' ');}, firstElementChild:{style:{}}, replaceChildren(...children){this.children=children;}, append(child){this.children.push(child);}, add(child){this.children.push(child);}, addEventListener(){}, click(){}, close(){}, showModal(){}});
  const listeners = new Map();
  const storage = new Map([['flash-me-v1', saved], ['flash-me-check-with-luna', lunaPreference]]);
  let exported;
  const context = {console, crypto:require('node:crypto').webcrypto, structuredClone, Blob, AbortController, setTimeout, clearTimeout, Option:function(text,value){this.text=text;this.value=value;},
    localStorage:{
      getItem(key) { if (failStorage) throw Error('unavailable'); return storage.get(key) ?? null; },
      setItem(key,value) { if (failStorage) throw Error('quota'); storage.set(key,value); }
    },
    document:{getElementById:id=>{if(!elements.has(id))elements.set(id,element());return elements.get(id);}, createElement:()=>element(), createTextNode:text=>({textContent:text}), querySelector:()=>null, addEventListener:(type,handler)=>listeners.set(type,handler)},
    URL:{createObjectURL:blob=>{exported=blob;return 'blob:test';},revokeObjectURL(){}},
    hljs:require('../static/vendor/highlight.js'), marked:require('../static/vendor/marked.js')
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync('static/renderer.js','utf8'),context);
  context.CardRenderer.renderText = renderText;
  for(const path of ['static/session.js','static/validation.js','static/handoff.js','static/deck-update.js','static/app.js']) vm.runInContext(fs.readFileSync(path,'utf8'),context);
  function key(target,key) {
    let prevented = false;
    listeners.get('keydown')({target,key,code:key === ' ' ? 'Space' : 'Digit' + key,preventDefault(){prevented=true;}});
    return prevented;
  }
  return {key,run:source=>vm.runInContext(source,context),stored:(key="flash-me-v1")=>storage.get(key),exported:()=>exported};
}
(async()=>{
  const study = app();
  assert.equal(study.run("$('draft-editor').hidden"),true);
  await study.run(`state.settings.shuffle=false; addDeck({key:'study',deck:'Study',cards:[
    {id:'a',front:'First',back:'Reference A'},{id:'b',front:'Second',back:'Reference B'}]})`);
  assert.equal(study.run("$('draft-editor').hidden"),false);
  const draft = study.run("$('draft')");
  assert.match(fs.readFileSync('static/index.html','utf8'), /<textarea id="draft"/);
  draft.tagName = 'TEXTAREA';
  draft.value = 'def answer\n  "<img>"\nend';
  draft.oninput();
  const highlighted = study.run("$('draft-highlight').innerHTML");
  assert.match(highlighted,/hljs-keyword/);
  assert.match(highlighted,/&lt;img&gt;/);
  assert.equal(study.key(draft,' '),false);
  assert.equal(study.run('revealed'),false);
  study.key({tagName:'ARTICLE'},' ');
  assert.equal(study.run("$('answer').hidden"),false);
  assert.equal(draft.value,'def answer\n  "<img>"\nend');
  assert.equal(study.run("$('draft-highlight').innerHTML"),highlighted);
  for (const key of ['1','2','3','4']) {
    study.key(draft,key);
    assert.equal(study.run('position'),0);
    assert.equal(study.run('progress().a'),undefined);
  }
  study.run('save()');
  assert.doesNotMatch(study.stored(),/def answer/);
  assert.equal(app(study.stored()).run("$('draft').value"),'');
  study.key({tagName:'ARTICLE'},'2');
  assert.equal(study.run('queue[position]'),'b');
  assert.equal(draft.value,'');
  assert.equal(study.run("$('draft-highlight').innerHTML"),'');
  draft.value = 'second draft';
  draft.oninput();
  study.run("$('undo').onclick()");
  assert.equal(study.run('queue[position]'),'a');
  assert.equal(draft.value,'');
  assert.equal(study.run('revealed'),true);
  const advisory = app();
  await advisory.run(`state.settings.shuffle=false; addDeck({key:'fake',deck:'Fake',
    cards:[{id:'a',front:'Q',back:'A'},{id:'b',front:'Other',back:'Other reference'}]})`);
  advisory.run(`globalThis.requests=[];globalThis.fetch=(url,opts)=>new Promise(resolve=>{
    requests.push({url,opts,resolve});
  });`);
  const typeDraft = text => advisory.run(`draft.value=${JSON.stringify(text)}; draft.oninput()`);
  const toggle = enabled => advisory.run(`$('check-with-luna').checked=${enabled}; $('check-with-luna').onchange()`);
  const show = () => advisory.run("$('reveal').onclick()");
  const restart = () => advisory.run("$('restart').onclick()");
  const count = () => advisory.run('requests.length');
  const status = () => advisory.run("$('advisory').textContent");
  function respond(index, result, ok = true) {
    advisory.run(`requests[${index}].resolve({ok:${ok},json:async()=>(${JSON.stringify(result)})})`);
  }
  const result = {verdict:'partial',recommendation:'hard',explanation:'<b>detail</b>'};
  const unavailableRating = /^Luna · partial · Suggested rating unavailable — <b>detail<\/b>$/;
  const feedback = 'Luna · partial · Suggested: Hard — <b>detail</b>';

  assert.equal(advisory.run("$('check-with-luna').checked"),false);
  typeDraft('typed');
  show();
  assert.equal(count(),0);
  toggle(true);
  show();
  assert.equal(count(),0);
  const optInKey = 'flash-me-check-with-luna';
  assert.equal(advisory.stored(optInKey),'true');
  assert.equal(app(advisory.stored(),false,advisory.stored(optInKey)).run("$('check-with-luna').checked"),true);
  const lunaBackup = advisory.run('Handoff.makeBackup(state)');
  assert.equal(Object.hasOwn(lunaBackup.state.settings,'checkWithLuna'),false);
  for (const [preference, incoming, action] of [[null,true,'keep'],['true',false,'replace']]) {
    const target = app(null,false,preference);
    lunaBackup.state.settings.checkWithLuna = incoming;
    target.run(`chooseSnapshotImport=async()=>${JSON.stringify(action)}; confirmAction=async()=>true`);
    await target.run(`$('file').onchange({target:{files:[{name:'copy.json',size:1000,text:async()=>${JSON.stringify(JSON.stringify(lunaBackup))}}]}})`);
    assert.equal(target.run('deck().cards[0].id'),'a');
    assert.equal(target.run("$('check-with-luna').checked"),preference === 'true');
    assert.equal(target.stored(optInKey),preference);
    target.run("globalThis.submitted=0; fetch=async()=>{submitted++;return {ok:false,json:async()=>({error:'fixture'})}}; draft.value='typed'; draft.oninput()");
    await target.run("$('reveal').onclick()");
    assert.equal(target.run('submitted'),Number(preference === 'true'));
  }
  for (const invalid of ['1','TRUE','null']) {
    assert.equal(app(null,false,invalid).run("$('check-with-luna').checked"),false);
  }
  const unavailable = app(null,true,'true');
  assert.equal(unavailable.run("$('check-with-luna').checked"),false);
  unavailable.run("$('check-with-luna').checked=true; $('check-with-luna').onchange()");
  assert.match(unavailable.run("$('message').textContent"),/could not save/);

  restart();
  typeDraft('  ');
  show();
  assert.equal(count(),0);
  restart();
  typeDraft('typed');
  assert.equal(count(),0);
  advisory.key({tagName:'TEXTAREA'},' ');
  assert.equal(count(),0);
  const before = advisory.stored();
  advisory.key({tagName:'ARTICLE'},' ');
  assert.equal(advisory.run("$('answer').hidden"),false);
  assert.equal(advisory.run("$('back').children[0].textContent"),'A');
  assert.equal(advisory.run('draft.value'),'typed');
  assert.equal(status(),'Checking with Luna…');
  assert.equal(advisory.run("requests[0].url"),'/api/check-answer');
  assert.deepEqual(JSON.parse(advisory.run("requests[0].opts.body")),{draft:'typed',question:'Q',reference:'A'});
  show();
  assert.equal(count(),1);
  respond(0,result);
  await new Promise(resolve => setImmediate(resolve));
  show();
  assert.equal(status(),feedback);
  assert.equal(count(),1);
  assert.equal(advisory.stored(),before);
  toggle(false);
  assert.equal(status(),feedback);
  typeDraft('edited after feedback');
  assert.equal(status(),'');
  toggle(true);
  assert.equal(count(),1);

  restart();
  typeDraft('before edit');
  let pending = show();
  typeDraft('changed during check');
  respond(1,result);
  await pending;
  assert.equal(status(),'');
  assert.equal(count(),2);

  restart();
  typeDraft('previous card');
  pending = show();
  advisory.run("$('medium').onclick()");
  assert.equal(advisory.run('queue[position]'),'b');
  typeDraft('new card');
  const next = show();
  respond(3,result);
  await next;
  respond(2,{verdict:'correct',explanation:'Stale explanation.'});
  await pending;
  assert.equal(status(),feedback);
  assert.equal(count(),4);

  for (const [response, ok, expected] of [
    ...['wrong','medium','easy','  HARD '].map(rating => [
      {...result,recommendation:rating}, true, new RegExp('Suggested: ' + rating.trim(), 'i')
    ]),
    [{verdict:result.verdict,explanation:result.explanation}, true, unavailableRating],
    ...['again','unknown',null,42,{}].map(rating => [{...result,recommendation:rating}, true, unavailableRating]),
    [{...result,verdict:['correct']}, true, /invalid advisory/],
    [{...result,verdict:'unknown'}, true, /invalid advisory/],
    ...[null,{},' ','...', 'x'.repeat(301),'line\nbreak'].map(explanation => [
      {...result,explanation}, true, /invalid explanation/
    ]),
    [{error:'Another check is running.'}, false, /Another check/],
  ]) {
    restart();
    typeDraft('typed');
    const beforeError = advisory.stored();
    const index = count();
    pending = show();
    respond(index,response,ok);
    await pending;
    show();
    assert.match(status(),expected);
    assert.equal(advisory.run("$('advisory').innerHTML"),'');
    assert.equal(advisory.run("$('answer').hidden"),false);
    assert.equal(count(),index+1);
    assert.equal(advisory.stored(),beforeError);
  }
  for (const body of ['{"error":"Not found"}', '<html>Not found</html>']) {
    restart();
    typeDraft('typed');
    const index = count();
    const before404 = advisory.stored();
    pending = show();
    assert.equal(advisory.run("$('answer').hidden"),false);
    advisory.run(`globalThis.bodyReads=0; requests[${index}].resolve({
      status:404, ok:false, json:async()=>{bodyReads++; return JSON.parse(${JSON.stringify(body)})}
    })`);
    await pending;
    show();
    assert.equal(advisory.run('bodyReads'),0);
    assert.match(status(),/HTTP 404.*grading route.*not found.*restart python3 server\.py.*updated MiniFlash checkout.*address and port/i);
    assert.equal(advisory.run('draft.value'),'typed');
    assert.equal(advisory.stored(),before404);
    assert.equal(advisory.run("$('medium').hidden"),false);
    advisory.run("$('medium').onclick()");
    assert.equal(advisory.run("queue[position]"),'b');
    assert.equal(count(),index+1);
  }
  for (const stall of ['fetch', 'body']) {
    restart();
    typeDraft('typed');
    advisory.run(`globalThis.setTimeout = (fn, ms) => {globalThis.expire = fn; globalThis.delay = ms; return 42};
      globalThis.clearTimeout = id => {globalThis.cleared = id};
      globalThis.fetch = async (_, {signal}) => {
        requests.push({});
        const stalled = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
        return ${stall === 'fetch' ? 'stalled' : '{ok:true, json:()=>stalled}'};
      }`);
    const index = count();
    const beforeTimeout = advisory.stored();
    pending = show();
    assert.equal(advisory.run('delay'),40000);
    advisory.run('expire()');
    await pending;
    show();
    assert.equal(advisory.run('cleared'),42);
    assert.match(status(),/timed out/);
    assert.equal(count(),index+1);
    assert.equal(advisory.stored(),beforeTimeout);
    assert.equal(advisory.run('draft.value'),'typed');
  }
  // Simulate a future undo that restores a draft before it reveals the reference.
  advisory.run("$('medium').onclick(); const renderPresentation=render; render=()=>{renderPresentation();draft.value='restored draft';draft.oninput()}");
  const beforeUndo = count();
  advisory.run("$('undo').onclick()");
  assert.equal(advisory.run('draft.value'),'restored draft');
  assert.equal(advisory.run("$('answer').hidden"),false);
  assert.equal(count(),beforeUndo);
  const hostileId = '<img src=x onerror=alert(1)>';
  const code = 'puts   "<b>"\n' + '🙂'.repeat(90);
  const markdown = '**What prints?**\n\n```ruby\n' + code + '\n```';
  const html = '<p>Other <em>question</em></p>';
  // Supply the visible text that the browser would expose after rendering each front.
  const rendered = new Map([[markdown, 'What prints?\n\nruby\n' + code], [html, 'Other question']]);
  const confirmation = app(null, false, null, source => ({textContent:rendered.get(source) ?? source}));
  await confirmation.run(`Math.random=()=>0; state.settings.shuffle=true; addDeck({key:'identity',deck:'Identity',cards:[
    {id:'other',front:${JSON.stringify(html)},content_format:'html',back:'A'},
    {id:${JSON.stringify(hostileId)},front:${JSON.stringify(markdown)},back:'B'}]})`);
  const excerpt = 'What prints? ruby puts "<b>" ' + '🙂'.repeat(42) + '…';
  confirmation.run("reveal(); rate('wrong')");
  assert.equal(confirmation.run('queue[position]'),'other');
  assert.equal(confirmation.run("$('message').textContent"),`Card #${hostileId} rated Wrong — ${excerpt}`);
  assert.equal(confirmation.run("$('message').innerHTML"),'');
  confirmation.run("reveal(); rate('medium')");
  assert.equal(confirmation.run('queue[position]'),hostileId);
  assert.equal(confirmation.run("$('message').textContent"),'Card #other rated Medium — Other question');
  confirmation.run("$('undo').onclick()");
  assert.equal(confirmation.run('queue[position]'),'other');
  assert.equal(confirmation.run("$('message').textContent"),'Rating undone for Card #other. Choose your rating again.');
  assert.equal(confirmation.run('cardLabel(undefined)'),'Card');
  const update = app();
  await update.run(`
    state.settings.shuffle = false;
    const sample = n => Array.from({length:n}, (_,i) => ({id:String(i+1),front:'Q'+(i+1),back:'A',topic:'Ruby'}));
    const input = {key:'incoming-key',deck_id:'source',deck:'Renamed',supplied_ids:true,cards:sample(48)};
    input.cards[0].archived = true;
    input.cards[1].supersedes = ['1'];
    chooseDeckImport = async () => ({action:'update',target:'legacy'});
    let previewText = '', accept = true;
    confirmAction = async (_, text) => { previewText = text; return accept; };
    globalThis.fetch = async () => ({ok:true,json:async()=>input});
    addDeck({key:'legacy',deck:'Original',cards:sample(34)})
  `);
  const importFile = () => update.run(" $('file').onchange({target:{files:[{name:'synthetic.json',size:100,text:async()=>'{}'}]}})");
  update.run("state.settings.topic='Ruby'; reveal();rate('wrong');draft.value='my draft';showAnswer()");
  const beforeUpdate = update.stored();
  update.run('accept=false');
  await importFile();
  assert.equal(update.stored(),beforeUpdate);
  update.run('accept=true');
  await importFile();
  assert.match(update.run('previewText'),/14 added · 32 unchanged · 1 archived · 0 restored · 1 metadata · 0 conflicts/);
  const merged = JSON.parse(update.stored());
  assert.equal(merged.active,'legacy');
  assert.equal(merged.decks[0].deck_id,'source');
  assert.equal(merged.decks[0].cards.length,48);
  assert.deepEqual(merged.decks[0].cards[1].supersedes,['1']);
  assert.deepEqual(merged.progress,JSON.parse(beforeUpdate).progress);
  assert.deepEqual(merged.session.queue,Array.from({length:47},(_,i)=>String(i+2)));
  assert.deepEqual(merged.session.retries,[]);
  assert.equal(update.run("draft.value"),'my draft');
  assert.equal(update.run("revealed"),true);
  assert.equal(update.run("state.settings.topic"),'Ruby');
  assert.equal(update.run("$('undo').disabled"),true);
  update.run("$('undo').onclick()");
  await importFile();
  assert.equal(update.stored(),JSON.stringify(merged));
  assert.match(update.run("$('message').textContent"),/already up to date/);
  const restoredUpdate = app(update.stored());
  assert.equal(restoredUpdate.run('queue[position]'),'2');
  restoredUpdate.run("$('backup').onclick()");
  const portable = JSON.parse(await restoredUpdate.exported().text());
  assert.deepEqual(JSON.parse(restoredUpdate.run(`JSON.stringify(Handoff.parseBackup(${JSON.stringify(portable)}))`)),merged);

  for (const [mutation,error] of [
    ["bad.deck_id='other'",/deck_id/],
    ["delete bad.deck_id",/deck_id/],
    ["bad.supplied_ids=false",/stable supplied/],
    ["bad.cards.push(bad.cards[0])",/Invalid/],
    ["bad.cards[0].archived='true'",/Invalid/],
    ["bad.cards[0].front='edit';bad.cards[1].back='edit'",/2 conflicts.*1, 2/]
  ]) {
    update.run(`globalThis.bad=structuredClone(input); ${mutation}; fetch=async()=>({ok:true,json:async()=>bad})`);
    await importFile();
    assert.match(update.run("$('message').textContent"),error);
    assert.equal(update.stored(),JSON.stringify(merged));
  }
  update.run(`fetch=async()=>({ok:true,json:async()=>input}); input.cards=input.cards.slice(0,2);
    delete input.cards[0].archived; input.cards[0].tags=['changed'];input.cards[1].archived=true`);
  await importFile();
  assert.equal(update.run("deck().cards[0].archived"),true);
  assert.equal(update.run("deck().cards.length"),48);
  assert.equal(update.run('queue[position]'),'3');
  assert.equal(update.run('draft.value'),'');
  update.run("input.cards[0].archived=false");
  await importFile();
  assert.match(update.run('previewText'),/1 restored/);
  assert.equal(update.run('queue.at(-1)'),'1');
  assert.deepEqual(JSON.parse(update.stored()).progress,merged.progress);
  update.run("reveal();rate('easy');input.cards=sample(48).map(c=>({...c,archived:true}))");
  await importFile();
  assert.deepEqual(JSON.parse(update.stored()).session,{active:'legacy',queue:[],position:0,round:1,retries:[],setAside:[]});
  update.run("$('restart').onclick();$('missed').checked=true;$('missed').onchange()");
  assert.equal(update.run('queue.length'),0);
  const oldQueue = structuredClone(merged);
  oldQueue.session.queue.unshift('1');
  oldQueue.session.retries = [{id:'1',remaining:1}];
  assert.equal(app(JSON.stringify(oldQueue)).run("queue.includes('1') || retries.length > 0"),false);
  oldQueue.session.queue.shift();
  oldQueue.session.retries = [];
  oldQueue.session.setAside = ['1'];
  assert.equal(update.run(`Handoff.parseBackup({format:'flash-me-backup-v1',state:${JSON.stringify(oldQueue)}}).session.setAside.length`),0);
  const firstImport = app();
  await firstImport.run("importDeck({key:'only',deck:'New',cards:[{id:'a',front:'Q',back:'A',archived:true}]})");
  assert.equal(firstImport.run('queue.length'),0);
  assert.match(firstImport.run("$('decks').children[0].innerHTML"),/0 active · 1 archived/);
  const selection = app();
  await selection.run("addDeck({key:'one',deck:'Same name',cards:[{id:'a',front:'Q',back:'A'}]})");
  await selection.run("addDeck({key:'two',deck:'Same name',cards:[{id:'b',front:'Other',back:'A'}]})");
  selection.run(`draft.value='keep'; $('import-dialog').addEventListener=(_,callback)=>{globalThis.finishChoice=callback};
    globalThis.applied=importDeck({key:'source',deck:'Same name',supplied_ids:true,cards:[{id:'c',front:'New',back:'A'}]})`);
  assert.equal(selection.run("$('update-target').value"),'');
  assert.equal(selection.run("$('preview-update').disabled"),true);
  await selection.run(`$('update-target').value='one'; $('update-target').onchange();
    confirmAction=async()=>true; $('import-dialog').returnValue='update'; finishChoice(); applied`);
  assert.equal(selection.run('state.active'),'two');
  assert.equal(selection.run('draft.value'),'keep');
  assert.deepEqual(JSON.parse(selection.stored()).decks.map(d=>d.cards.map(c=>c.id)),[['a','c'],['b']]);
  const cram = app();
  await cram.run(`state.settings.shuffle=false; addDeck({key:'cram',deck:'Cram',
    cards:Array.from({length:8},(_,i)=>({id:String(i),front:'Question '+i,back:'A'}))})`);
  for (const [key, label] of [['1','Wrong'],['2','Hard'],['4','Easy'],['3','Medium']]) {
    const id = cram.run('queue[position]');
    cram.run('reveal()');
    cram.key({tagName:'ARTICLE'},key);
    assert.equal(cram.run("$('message').textContent"),`Card #${id} rated ${label} — Question ${id}`);
  }
  const snapshot = JSON.parse(cram.stored());
  assert.deepEqual(snapshot.session.setAside,['2']);
  assert.equal(snapshot.session.retries.length,2);
  assert.equal(cram.run('queue[position]'),'0');
  const resumed = app(cram.stored());
  assert.equal(resumed.run('queue[position]'),'0');
  resumed.run("reveal(); $('easy').onclick(); $('undo').onclick()");
  assert.deepEqual(JSON.parse(resumed.stored()),snapshot);
  resumed.run("$('backup').onclick()");
  const exported = await resumed.exported().text();
  const restored = app();
  restored.run("chooseSnapshotImport=async()=> 'keep'");
  await restored.run(`$('file').onchange({target:{files:[{name:'copy.json',size:1000,text:async()=>${JSON.stringify(exported)}}]}})`);
  const copy = JSON.parse(restored.stored());
  assert.deepEqual(copy.progress[copy.active],snapshot.progress.cram);
  assert.deepEqual(copy.session,{...snapshot.session,active:copy.active});
  restored.run("$('shuffle').onchange()");
  assert.equal(restored.run("queue.includes('2')"),false);
  restored.run("$('restart').onclick()");
  assert.equal(restored.run("queue.length"),8);
  assert.deepEqual(JSON.parse(restored.stored()).progress,copy.progress);
  const ui=app();
  await ui.run(`addDeck({key:'deck',deck:'Example',cards:[{id:'one',front:'Q',back:'A',topic:'Ruby',tags:['one','two']}]})`);
  ui.run(`reveal();rate('wrong')`);
  assert.equal(ui.run(`progress().one.seen`),1);
  assert.equal(ui.run(`round`),2);
  ui.run(`$('undo').onclick()`);
  assert.equal(ui.run(`progress().one`),undefined);
  assert.equal(ui.run(`round`),1);
  assert.equal(ui.run(`revealed`),true);
  ui.run(`rate('wrong');state.settings.missed=true;newRound();reveal();rate('easy')`);
  assert.equal(ui.run(`queue.length`),0);
  assert.equal(ui.run(`progress().one.seen`),2);
  const reloaded=app(ui.stored());
  assert.equal(reloaded.run(`queue.length`),0);
  assert.equal(reloaded.run(`round`),ui.run(`round`));
  await assert.rejects(ui.run(`addDeck({key:'bad',deck:'Bad',cards:[{id:'one',front:'Q',back:'A',topic:{toString:null}}]})`),/invalid cards or metadata/);
  assert.equal(ui.run(`state.decks.length`),1);
  ui.run(`confirmAction=async()=>true`);
  await ui.run(`$('delete').onclick()`);
  assert.equal(ui.run(`state.active`),null);
  assert.equal(ui.run(`state.session`),null);
  assert.equal(ui.run(`validState(state)`),true);
  assert.equal(ui.run(`$('reveal').disabled`),true);
  ui.run(`$('backup').onclick()`);
  const backup=JSON.parse(await ui.exported().text());
  assert.equal(backup.state.decks.length,0);
  assert.equal(require('../static/validation.js').validState(backup.state),true);
  const emptyReload=app(ui.stored());
  assert.equal(emptyReload.run(`state.decks.length`),0);
  assert.equal(emptyReload.run(`validState(state)`),true);
  ui.run(`chooseSnapshotImport=async()=> 'keep'`);
  ui.run(`globalThis.backupText=${JSON.stringify(JSON.stringify( {format:'flash-me-backup-v1',state:{decks:[],active:null,progress:{},settings:{shuffle:true,missed:false,topic:''},session:null}} ))}`);
  await ui.run(`$('file').onchange({target:{files:[{name:'backup.json',size:21*1024*1024,text:async()=>backupText}],value:'backup.json'}})`);
  assert.equal(ui.run(`$('message').textContent`),'The incoming snapshot is empty. Your current data was kept.');
  await ui.run(`$('file').onchange({target:{files:[{name:'deck.json',size:21*1024*1024,text:async()=>'{}'}],value:'deck.json'}})`);
  assert.match(ui.run(`$('message').textContent`),/deck file smaller than 20 MB/);
  await ui.run(`$('file').onchange({target:{files:[{name:'backup.json',size:257*1024*1024,text:async()=>{throw Error('should not read oversized file')}}],value:'backup.json'}})`);
  assert.match(ui.run(`$('message').textContent`),/Backups must be smaller than 256 MB/);
  const quota=app(null,true);
  await quota.run(`addDeck({key:'deck',deck:'Example',cards:[{id:'one',front:'Q',back:'A'}]})`);
  assert.equal(quota.run(`$('storage-warning').hidden`),false);
  assert.match(quota.run(`$('message').textContent`),/Ready:/);
  quota.run(`$('backup').onclick()`);
  assert.equal(JSON.parse(await quota.exported().text()).state.decks.length,1);
  const author=app();
  author.run(`$('add').onclick();$('edit-front').value='Question';$('edit-back').value='Answer';$('edit-topic').value='Ruby';$('edit-tags').value='code important';$('edit-subdeck').value='Language::Ruby';$('edit-form').onsubmit({preventDefault(){}})`);
  assert.equal(author.run(`state.decks[0].deck`),'My cards');
  assert.match(author.run(`state.decks[0].cards[0].id`),/^[0-9a-f-]{36}$/);
  const stableId=author.run(`state.decks[0].cards[0].id`);
  author.run(`reveal();rate('wrong')`);
  await author.run(`$('edit').onclick()`);
  author.run(`$('edit-topic').value='Language';$('edit-form').onsubmit({preventDefault(){}})`);
  assert.equal(author.run(`progress()[${JSON.stringify(stableId)}].seen`),1);
  await author.run(`$('edit').onclick()`);
  author.run(`$('edit-back').value='A better answer';$('edit-form').onsubmit({preventDefault(){}})`);
  assert.equal(author.run(`progress()[${JSON.stringify(stableId)}]`),undefined);
  assert.equal(author.run(`state.decks[0].cards[0].id`),stableId);
  assert.match(author.run(`$('message').textContent`),/ratings were reset/);
  author.run(`$('add').onclick();$('edit-front').value='Second';$('edit-back').value='Answer';$('edit-topic').value='Language';$('edit-tags').value='other';$('edit-subdeck').value='Language::Python';$('edit-form').onsubmit({preventDefault(){}})`);
  assert.equal(author.run(`state.decks[0].cards.length`),2);
  author.run(`state.settings={shuffle:false,missed:false,topic:'Language',tag:'code',subdeck:'Language'};newRound();save()`);
  assert.equal(author.run(`queue.length`),1);
  assert.equal(author.run(`queue[0]`),stableId);
  const authorReload=app(author.stored());
  assert.equal(authorReload.run(`state.settings.subdeck`),'Language');
  assert.equal(authorReload.run(`queue[0]`),stableId);
  author.run(`state.settings.missed=true;newRound()`);
  assert.equal(author.run(`queue.length`),0);
  const editedSource=app();
  await editedSource.run(`addDeck({key:'same',deck:'Source',cards:[{id:'x',front:'Q',back:'Original'}]})`);
  editedSource.run(`reveal();rate('easy')`);
  await editedSource.run(`addDeck({key:'same',deck:'Source',cards:[{id:'x',front:'Q',back:'Changed'}]})`);
  assert.equal(editedSource.run(`state.decks.length`),2);
  assert.equal(editedSource.run(`state.decks[0].cards[0].back`),'Original');
  assert.equal(editedSource.run(`state.progress.same.x.seen`),1);
  assert.equal(editedSource.run(`Object.keys(progress()).length`),0);
  const handoff=app();
  await handoff.run(`addDeck({key:'same',deck:'Local',cards:[{id:'x',front:'Q',back:'Local answer'}]})`);
  handoff.run(`reveal();rate('medium');reveal();rate('wrong');chooseSnapshotImport=async()=> 'keep'`);
  const incoming={format:'flash-me-backup-v1',schema:1,label:'Laptop',exported_at:'2026-10-31T12:00:00Z',state:{decks:[{key:'same',deck:'Incoming',cards:[{id:'x',front:'Different Q',back:'Different answer'}]}],active:'same',progress:{same:{x:{seen:1,misses:1,got:0,last:'again'}}},settings:{shuffle:false,missed:false,topic:'',tag:'',subdeck:''},session:{active:'same',queue:['x'],position:0,round:7}}};
  handoff.run(`globalThis.incomingText=${JSON.stringify(JSON.stringify(incoming))}`);
  const importIncoming=`$('file').onchange({target:{files:[{name:'handoff.json',size:500,text:async()=>incomingText}],value:'handoff.json'}})`;
  await handoff.run(importIncoming);
  assert.equal(handoff.run(`state.decks.length`),2);
  assert.equal(handoff.run(`state.progress.same.x.seen`),2);
  assert.equal(handoff.run(`progress().x.seen`),1);
  assert.equal(handoff.run(`round`),7);
  assert.notEqual(handoff.run(`state.active`),'same');
  assert.match(handoff.run(`deck().deck`),/Laptop/);
  assert.equal(handoff.run(`state.decks[0].cards[0].back`),'Local answer');
  const untouched=handoff.run(`JSON.stringify(state)`);
  handoff.run(`globalThis.savedIncomingText=incomingText;incomingText=JSON.stringify({format:'flash-me-backup-v1',state:{decks:[],active:null,progress:{},settings:{shuffle:true,missed:false,topic:''},session:null}})`);
  await handoff.run(importIncoming);
  assert.equal(handoff.run(`JSON.stringify(state)`),untouched);
  handoff.run(`incomingText=savedIncomingText`);
  handoff.run(`chooseSnapshotImport=async()=> 'cancel'`);
  await handoff.run(importIncoming);
  assert.equal(handoff.run(`JSON.stringify(state)`),untouched);
  handoff.run(`chooseSnapshotImport=async()=> 'replace';confirmAction=async()=>false`);
  await handoff.run(importIncoming);
  assert.equal(handoff.run(`JSON.stringify(state)`),untouched);
  handoff.run(`confirmAction=async()=>true`);
  await handoff.run(importIncoming);
  assert.equal(handoff.run(`state.decks.length`),1);
  assert.equal(handoff.run(`state.active`),'same');
  assert.equal(handoff.run(`progress().x.seen`),1);
  const beforeInvalid=handoff.run(`JSON.stringify(state)`);
  handoff.run(`incomingText=JSON.stringify({format:'flash-me-backup-v1',state:{decks:[]}})`);
  await handoff.run(importIncoming);
  assert.equal(handoff.run(`JSON.stringify(state)`),beforeInvalid);
  console.log('App controller tests passed: Ruby draft/reveal/navigation/shortcuts; study/undo; empty and oversized backups; quota export; add cards/stable IDs; content reset; composed filters/resume; separate snapshots; canceled/confirmed replacement; malformed data preservation.');
})().catch(error=>{console.error(error);process.exitCode=1;});
