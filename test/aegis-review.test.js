import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { analyzeContentEvidence } from '../lib/content-intelligence.js';
import { buildTopFixes } from '../lib/page-actions.js';
import { compareSavedReports } from '../lib/report-comparison.js';
import { createReportSnapshot } from '../lib/report-storage.js';
const url='https://example.com/guide';
const evidence=html=>analyzeContentEvidence(load(html),{resolvedUrl:url,language:'en',visibleText:'Guide',title:'Guide',metaDescription:'Description',headings:{h1s:['Guide']}});
const report=(id,contentEvidence,extra={})=>({_id:id,scanDate:id==='before'?'2026-01-01':'2026-02-01',...createReportSnapshot({success:true,resolvedUrl:url,analysisVersion:'review-v1',contentEvidence,...extra})});
const compare=(a,b,extra={})=>compareSavedReports(report('before',a),report('after',b,extra));
test('stable check and element identities distinguish fixed, persistent and new issues',()=>{
 const before=evidence('<main><img id="fixed" src="/a.png"><img id="persistent" src="/b.png"><img id="new" src="/c.png" alt="Example"></main>');
 const after=evidence('<main><img id="new" src="/c.png"><img id="persistent" src="/renamed.png"><img id="fixed" src="/a.png" alt="Observed example"></main>');
 const statuses=Object.fromEntries(compare(before,after).issueChanges.map(x=>[x.elementId,x.status]));
 assert.deepEqual(statuses,{'image#fixed':'fixed','image#persistent':'stillPresent','image#new':'newIssue'});
});
test('bounded, failed, missing and incompatible checks do not imply a fix',()=>{
 const before=evidence('<main><img id="target" src="/a.png"></main>');
 const after=evidence('<main>'+Array.from({length:201},(_,i)=>`<img id="other${i}" src="/b${i}.png" alt="Example">`).join('')+'<img id="target" src="/a.png"></main>');
 assert.equal(compare(before,after).issueChanges[0].status,'unavailable');
 for(const changed of [{...before,checks:{}},{...before,checks:{...before.checks,imageAlt:{...before.checks.imageAlt,available:false}}},{...before,checks:{...before.checks,imageAlt:{...before.checks.imageAlt,method:'other'}}}]) assert.ok(compare(before,changed).issueChanges.every(x=>x.status==='unavailable'));
 assert.ok(compare(before,before,{analysisVersion:'other'}).issueChanges.every(x=>x.status==='unavailable'));
});
test('sampled link timeouts stay unavailable while a confirmed repaired URL is fixed',()=>{
 const technical=(status)=>({technicalMonitor:{checks:[{code:'internalLinks',method:'technical-v2',available:true,complete:false,elements:{'https://example.com/link':status}}]}});
 const empty=evidence('<main></main>');
 const before=report('before',empty,technical(false));
 assert.equal(compareSavedReports(before,report('after',empty,technical(null))).issueChanges[0].status,'unavailable');
 assert.equal(compareSavedReports(before,report('after',empty,technical(true))).issueChanges[0].status,'fixed');
});
test('top fixes use observed page actions, never pad to three and bound duplicate entries',()=>{
 const content=evidence('<main><img src="/a.png"></main>');
 let fixes=buildTopFixes({contentEvidence:content});
 assert.equal(fixes.length,1);assert.equal(fixes[0].url,url);assert.match(fixes[0].whatToChange,/a.png/);assert.ok(fixes[0].verification);
 assert.equal(buildTopFixes({contentEvidence:evidence('<main></main>')}).length,0);
 content.findings.push(...Array(6).fill(content.findings[0]));assert.equal(buildTopFixes({contentEvidence:content}).length,1);
});

test('localized report cards preserve zero, unavailable values and escape page content',async()=>{
 const {readFileSync}=await import('node:fs');
 const {JSDOM}=await import('jsdom');
 const dom=new JSDOM('<section id="topFixesCard"></section><section id="scoreGuideCard"></section>',{url:'https://app.example',runScripts:'outside-only'});
 try{
  const {window}=dom;
  for(const file of ['languages.js','review-language.js','review-ui.js'])window.eval(readFileSync(new URL('../public/'+file,import.meta.url),'utf8'));
  const malicious='<img src=x onerror=alert(1)>';
  const data={overallAIVisibilityScore:0,seoScore:null,topFixes:[{id:'one',code:'missingTitle',url:'https://example.com',params:{topic:malicious},whatToChange:'Observed action',evidence:malicious,verificationKey:'verify_missingTitle'}]};
  for(const locale of ['en','ur','ps','ar']){
   window.ReportLanguage.set(locale);window.AegisReview.renderReport(data);
   assert.equal(window.document.querySelectorAll('img').length,0);
   assert.match(window.document.getElementById('scoreGuideCard').textContent,/0\/100/);
   assert.ok(window.document.getElementById('scoreGuideCard').textContent.includes(window.ReportLanguage.t('unavailable')));
   assert.notEqual(window.ReportLanguage.t('verify_missingTitle'),'verify_missingTitle');
   assert.equal(window.document.documentElement.dir,locale==='en'?'ltr':'rtl');
  }
 }finally{dom.window.close();}
});
