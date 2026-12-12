const test = require('node:test');
const assert = require('node:assert/strict');
const {resolvePublicIdentifier, crossrefTitleCandidates} = require('./public-identifiers.cjs');

test('Crossref title discovery sends only the title and preserves competing works for local review', async () => {
  const title = 'Field studies & plant migration';
  const work = {DOI:'10.5555/Field', title:[title], subtitle:['A review'], type:'journal-article',
    author:[{given:'Ana',family:'Lopez',affiliation:[{name:'Example'}]},{given:'Jo',family:'Lee'}],
    issued:{'date-parts':[[2022,1]]}, abstract:'Unrequested text'};
  const items = [work, {...work, DOI:'10.5555/conf', type:'proceedings-article'},
    {...work, DOI:'10.5555/pre', type:'posted-content'}, {DOI:'unrelated'}, null];
  const read = async target => {
    const url = new URL(target);
    assert.equal(url.origin + url.pathname, 'https://api.crossref.org/works');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      'query.title':title, rows:'10', select:'DOI,title,subtitle,author,type,issued',
    });
    return {message:{items}};
  };
  const results = await crossrefTitleCandidates('  Field studies  &\nplant migration ', read);
  assert.deepEqual(results.map(r=>r.itemType), ['journalArticle','conferencePaper','preprint']);
  assert.deepEqual(results[0], {
    DOI:'10.5555/field', title:title + ': A review', itemType:'journalArticle', date:'2022',
    creators:[{creatorType:'author',firstName:'Ana',lastName:'Lopez'},{creatorType:'author',firstName:'Jo',lastName:'Lee'}],
  });
  items.push(...Array(11).fill(work));
  assert.ok((await crossrefTitleCandidates(title,read)).length <= 10);
  for (const text of ['', 'x'.repeat(513), 'Title with contact nobody@example.org']) {
    assert.deepEqual(await crossrefTitleCandidates(text,assert.fail), []);
  }
});

test('map only the PMC article itself and validate the exact requested ID', async () => {
  const links = [{dbto:'pubmed',linkname:'pmc_refs_pubmed',links:['88','99']},{dbto:'pubmed',linkname:'pmc_pubmed',links:['1234']}];
  const doc = {linksets:[{dbfrom:'pmc',ids:['9876'],linksetdbs:links}]};
  const read = async uri => {
    const u=new URL(uri);assert.equal(u.hostname,'eutils.ncbi.nlm.nih.gov');assert.equal(u.searchParams.get('id'),'9876');return doc;
  };
  assert.deepEqual(await resolvePublicIdentifier('PMCID:PMC9876',read),{identifier:{PMID:'1234'},pmcid:'PMC9876'});
  doc.linksets[0].ids=['9012'];assert.equal(await resolvePublicIdentifier('PMCID:PMC9876',read),null);
  doc.linksets[0].ids=['9876'];doc.linksets[0].linksetdbs=[links[0]];assert.equal(await resolvePublicIdentifier('PMCID:PMC9876',read),null);
});
test('accept a PII only when the registry returns one work with exactly that alternative ID', async () => {
  const id='S0048733307001369', row={DOI:'10.1016/example','alternative-id':[id]};
  const message={'total-results':1,items:[row]};
  const get=async uri=>{assert.equal(new URL(uri).searchParams.get('filter'),'alternative-id:'+id);return {message};};
  assert.deepEqual(await resolvePublicIdentifier('PII:'+id,get),{identifier:{DOI:row.DOI}});
  row['alternative-id']=['OTHER'];assert.equal(await resolvePublicIdentifier('PII:'+id,get),null);
  row['alternative-id']=[id];message['total-results']=2;assert.equal(await resolvePublicIdentifier('PII:'+id,get),null);
  assert.equal(await resolvePublicIdentifier('PII:invalid',()=>assert.fail()),undefined);
});
