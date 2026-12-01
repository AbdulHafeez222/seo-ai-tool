import assert from 'node:assert/strict';
import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import axios from 'axios';
import { chromium } from 'playwright';
import { safeHttp } from '../lib/outbound.js';
import { googleHttp, GSC_SCOPE } from '../lib/google-search-console.js';

const uri = process.env.TEST_MONGODB_URI;
assert.match(uri || '', /^mongodb:\/\/127\.0\.0\.1:27019\/seo_beta_acceptance(?:\?|$)/);
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'ERROR';
delete process.env.MONGODB_URI;
const api = await import('../server.js');
await mongoose.connect(uri);
await Promise.all([api.User.init(), api.Report.init(), api.Project.init(), api.SiteCrawlJob.init()]);
const output = path.resolve(process.env.BROWSER_OUTPUT_DIR || 'work/browser-acceptance');
await mkdir(output, { recursive: true });
const server = api.app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const email = `browser-${crypto.randomUUID()}@example.com`;
const password = crypto.randomBytes(20).toString('hex');
const account = await api.User.create({ email, passwordHash: await api.hashPassword(password), apiKey: api.generateApiKey() });
const copy = {
  en: ['Evidence testing guide', 'How does this guide work?', 'This guide explains how to test a website using observed evidence. It includes clear examples and practical steps for readers.'],
  ur: ['ویب سائٹ کی جانچ کا طریقہ', 'ویب سائٹ کی جانچ کیسے کریں؟', 'اس رہنمائی میں ویب سائٹ کی جانچ کے لیے واضح مثالیں اور عملی اقدامات شامل ہیں۔ اصل مواد کی بنیاد پر رپورٹ تیار کی جاتی ہے۔'],
  ps: ['د وېبپاڼې د ازموینې لارښود', 'وېبپاڼه څنګه ازمویل کېږي؟', 'دا لارښود د وېبپاڼې د ازموینې لپاره روښانه بېلګې او عملي ګامونه وړاندې کوي. راپور د لیدل شوي اصلي متن پر بنسټ جوړېږي.'],
  ar: ['دليل اختبار الموقع', 'كيف يتم اختبار الموقع؟', 'يشرح هذا الدليل كيفية اختبار الموقع باستخدام الأدلة المرصودة. يتضمن أمثلة واضحة وخطوات عملية للقارئ ويعتمد على محتوى الصفحة الفعلي.']
};
const original = { get: safeHttp.get, head: safeHttp.head, psi: axios.get, lookup: dns.lookup, googleRequest: googleHttp.request };
dns.lookup = async (host, options, ...rest) => {
  if (host === 'example.com') return options?.all ? [{ address: '8.8.8.8', family: 4 }] : { address: '8.8.8.8', family: 4 };
  return original.lookup(host, options, ...rest);
};
safeHttp.get = async url => {
  const locale = new URL(url).pathname.split('/')[1];
  const [title, question, answer] = copy[locale] || copy.en;
  const paragraphs = Array.from({ length: 20 }, () => `<p>${answer}</p>`).join('');
  const html = `<html lang="${locale}" dir="${locale === 'en' ? 'ltr' : 'rtl'}"><head><title>${title}</title><meta name="viewport" content="width=device-width"><link rel="canonical" href="${url}"></head><body><main><h1>${title}</h1><h2>${question}</h2>${paragraphs}<h2>${question}</h2><img src="/diagram.png"></main><footer><a href="/privacy">Privacy</a></footer></body></html>`;
  return { status: 200, headers: {}, safeFinalUrl: url, safeRedirectChain: [], data: url.endsWith('/robots.txt') ? 'User-agent: *\nAllow: /' : url.endsWith('/sitemap.xml') ? '<urlset><url><loc>https://example.com/en</loc></url></urlset>' : html };
};
safeHttp.head = async () => ({ status: 200 });
axios.get = async () => ({ status: 503 });
let browser;
const checks = [];
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const requests = [];
  page.on('request', request => { if (request.url().startsWith(base)) requests.push(new URL(request.url()).pathname); });
  await page.goto(base);
  await page.waitForFunction(() => window.authReady);
  await page.evaluate(() => window.authReady);
  assert.match(await page.locator('#scanBtn').textContent(), /Log in to scan/);
  await page.locator('#url').fill('https://example.com/retained');
  await page.locator('#competitorUrl').fill('https://competitor.example/retained');
  await page.locator('#keyword').fill('retained keyword');
  const initialScans=requests.filter(x=>x==='/scan').length;
  for(const [locale,width] of [['en',1440],['ar',390]]){
    await page.setViewportSize({width,height:1000});
    await page.selectOption('#reportLanguage',locale);
    await page.locator('#scanBtn').click();
    await page.locator('#authModalOverlay.open').waitFor();
    assert.equal(await page.locator('#url').inputValue(),'https://example.com/retained');
    await page.screenshot({path:path.join(output,`signed-out-${width}.png`)});
    await page.evaluate(()=>closeAuthModal());
  }
  await page.selectOption('#reportLanguage','en');
  await page.setViewportSize({width:1440,height:1000});
  await page.locator('#scanBtn').click();
  await page.locator('#authModalOverlay.open').waitFor();
  assert.equal(requests.filter(x=>x==='/scan').length,initialScans);
  assert.equal((await api.User.findById(account._id)).scansToday,0);
  // Public pages use a separate context without cookies and never call private APIs.
  const publicContext=await browser.newContext();
  const publicPage=await publicContext.newPage();
  const publicRequests=[];
  publicPage.on('request',request=>{if(request.url().startsWith(base))publicRequests.push(new URL(request.url()).pathname);});
  const landing=await publicPage.goto(base+'/welcome');
  assert.equal(landing.status(),200);
  assert.equal(landing.headers()['x-robots-tag'],undefined);
  assert.equal(await publicPage.locator('meta[name="robots"]').getAttribute('content'),'index,follow');
  assert.equal(await publicPage.locator('link[rel="canonical"]').getAttribute('href'),'https://seo-ai-tool-production-ab4f.up.railway.app/welcome');
  assert.match(await (await publicContext.request.get(base+'/robots.txt')).text(),/Allow: \/welcome/);
  assert.equal((await publicContext.request.get(base+'/reports')).status(),401);
  assert.equal((await publicContext.request.get(base+'/projects')).status(),401);
  assert.match((await publicContext.request.get(base+'/')).headers()['x-robots-tag'],/noindex/);
  for(const width of [1440,390]){
    await publicPage.setViewportSize({width,height:1000});
    await publicPage.selectOption('#reportLanguage',width===390?'ar':'en');
    assert.ok(await publicPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.doesNotMatch(await publicPage.locator('body').textContent(),/reportLanguage|verify_missingTitle/);
    await publicPage.screenshot({path:path.join(output,`landing-${width}.png`),fullPage:true});
  }
  await publicPage.goto(base+'/sample-report.html');
  await publicPage.locator('#topFixesCard li').first().waitFor();
  assert.equal(await publicPage.locator('#topFixesCard li').count(),2);
  await mkdir('public/images',{recursive:true});
  for(const [locale,width,name] of [['en',1440,'desktop'],['ar',390,'mobile']]){
    await publicPage.setViewportSize({width,height:1000});
    await publicPage.selectOption('#sampleLanguage',locale);
    assert.equal(await publicPage.locator('html').getAttribute('dir'),locale==='en'?'ltr':'rtl');
    assert.ok(await publicPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.doesNotMatch(await publicPage.locator('body').textContent(),/reportLanguage|verify_missingTitle/);
    const screenshot=path.join(output,`sample-${name}.png`);
    await publicPage.screenshot({path:screenshot});
    if(process.env.UPDATE_PUBLIC_SCREENSHOTS==='1')await copyFile(screenshot,`public/images/sample-${name}.png`);
    await publicPage.emulateMedia({media:'print'});
    assert.equal(await publicPage.locator('#topFixesCard').isVisible(),true);
    await publicPage.pdf({path:path.join(output,`sample-${name}.pdf`),printBackground:true});
    await publicPage.emulateMedia({media:'screen'});
  }
  assert.ok(!publicRequests.some(x=>/^\/(auth|scan|reports|projects|integrations)(?:\/|$)/.test(x)));
  await publicContext.close();
  await page.locator('#authEmail').fill(email);
  await page.locator('#authPassword').fill(password);
  await page.locator('#authSubmitBtn').click();
  await page.waitForFunction(() => document.getElementById('userMenuWrap').style.display !== 'none');
  assert.equal(await page.locator('#url').inputValue(),'https://example.com/retained');
  assert.equal(await page.locator('#competitorUrl').inputValue(),'https://competitor.example/retained');
  assert.equal(await page.locator('#keyword').inputValue(),'retained keyword');
  assert.match(await page.locator('#scanBtn').textContent(),/Confirm/);
  assert.equal(requests.filter(x=>x==='/scan').length,initialScans,'Login must not start a scan');
  await page.locator('#competitorUrl').fill('');
  for (const locale of Object.keys(copy)) {
    await page.selectOption('#reportLanguage', locale);
    await page.locator('#url').fill(`https://example.com/${locale}`);
    const completed = page.waitForResponse(response => response.url().includes('/scan?'));
    await page.locator('#scanBtn').click();
    const response = await completed;
    const result = await response.json();
    assert.equal(response.status(), 200, JSON.stringify(result));
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(result.persistence.fullReport, true);
    assert.ok(result.topFixes.length>0 && result.topFixes.length<=3);
    await page.locator('#topFixesCard').waitFor({state:'visible'});
    await page.locator('#contentIntelligenceCard').waitFor({ state: 'visible' });
    await page.waitForTimeout(1200);
    assert.equal(await page.locator('html').getAttribute('dir'), locale === 'en' ? 'ltr' : 'rtl');
    assert.ok((await page.locator('#contentIntelligenceResults').textContent()).includes(copy[locale][1]));
    const before = requests.length;
    const chargedBefore = (await api.User.findById(account._id)).scansToday;
    await page.selectOption('#reportLanguage', locale === 'en' ? 'ar' : 'en');
    await page.selectOption('#reportLanguage', locale);
    assert.equal(requests.length, before, 'Language switching must not fetch anything');
    assert.equal((await api.User.findById(account._id)).scansToday, chargedBefore);
    for (const [name, width] of [['desktop', 1440], ['mobile', 390]]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.locator('#contentIntelligenceCard').scrollIntoViewIfNeeded();
      const overflow = await page.evaluate(() => ({ width: innerWidth, content: document.documentElement.scrollWidth,
        controls: [...document.querySelectorAll('.btn-grid button')].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent.trim()) }));
      assert.ok(overflow.content <= width + 1, `${locale}/${name}: page overflows: ${JSON.stringify(overflow)}`);
      assert.deepEqual(overflow.controls, [], `${locale}/${name}: clipped controls`);
      await page.screenshot({ path: path.join(output, `${locale}-${name}.png`) });
      if (name === 'mobile') {
        await page.locator('.action-bar').scrollIntoViewIfNeeded();
        assert.equal(await page.locator('.nav-link-group').isVisible(), true);
        await page.screenshot({ path: path.join(output, `${locale}-navigation.png`) });
      }
      checks.push({ locale, viewport: name, width, overflow: false });
      await page.emulateMedia({media:'print'});
      assert.equal(await page.locator('#topFixesCard').isVisible(),true);
      await page.pdf({path:path.join(output,`${locale}-${name}-report.pdf`),preferCSSPageSize:true});
      await page.emulateMedia({media:'screen'});
    }
    await page.emulateMedia({ media: 'print' });
    const printCalls = await page.evaluate(async () => {
      const originalPrint = window.print;
      let calls = 0;
      window.print = () => { calls++; };
      try { await downloadPDF(); } finally { window.print = originalPrint; }
      return calls;
    });
    assert.equal(printCalls, 1, 'Export command must invoke the local print dialog');
    await page.pdf({ path: path.join(output, `${locale}-report.pdf`), preferCSSPageSize: true, printBackground: false });
    await page.emulateMedia({ media: 'screen' });
    api.scanCache.clear();
    await page.evaluate(id => viewReportDetail(id), result.reportId);
    await page.locator('[data-open-saved-report]').click();
    await page.waitForFunction(() => !document.getElementById('reportDetailModalOverlay').classList.contains('open'));
    assert.equal((await api.User.findById(account._id)).scansToday, chargedBefore);
    assert.ok((await page.locator('#contentIntelligenceResults').textContent()).includes(copy[locale][1]));
  }
  assert.deepEqual(errors, []);
  assert.equal((await api.User.findById(account._id)).scansToday, 4);
  assert.equal(await api.Report.countDocuments({ userId: account._id }), 4);
  const project = await api.Project.create({ userId: account._id, name: 'Search performance fixture', urls: ['https://example.com/'] });
  const coverage=(passed,available=true)=>({method:'browser-v1',available,complete:true,elements:{page:passed}});
  const finding=code=>({code,elementId:'page',params:{topic:'Guide'},evidence:{url:'https://example.com/guide',observed:'Fixture observation for '+code}});
  const fixture = {success:true,resolvedUrl:'https://example.com/guide',analysisVersion:'browser-workflow-v1',seoScore:0,title:'Before title',
    contentEvidence:{checks:{missingH1:coverage(false),missingLanguage:coverage(false),missingDescription:coverage(true),imageAlt:coverage(false)},
      findings:['missingH1','missingLanguage','imageAlt'].map(finding)}};
  const beforeReport=await api.saveReportToDatabase(fixture,{}, {userId:account._id,projectId:project._id});
  const afterReport=await api.saveReportToDatabase({...fixture,title:'After title',seoScore:30,contentEvidence:{
    checks:{missingH1:coverage(true),missingLanguage:coverage(false),missingDescription:coverage(false),imageAlt:coverage(null,false)},
    findings:['missingLanguage','missingDescription'].map(finding)}}, {}, {userId:account._id,projectId:project._id});
  await page.evaluate(() => openGrowthModal());
  assert.equal(await page.locator('#growthProject').inputValue(), String(project._id));
  const csv = clicks => 'Top queries,Clicks,Impressions,Position\n"<img src=x onerror=window.INJECTED=1>",' + clicks + ',1000,9\n' + Array.from({ length: 5 }, (_, i) => `peer${i},100,1000,9`).join('\n');
  for (const [slot, start, end, clicks] of [['baseline', '2026-01-01', '2026-01-28', 50], ['current', '2026-02-01', '2026-02-28', 1]]) {
    await page.selectOption('#growthSlot', slot);
    await page.locator('#growthStart').fill(start); await page.locator('#growthEnd').fill(end);
    await page.locator('#growthCsv').setInputFiles({ name: 'Queries.csv', mimeType: 'text/csv', buffer: Buffer.from(csv(clicks)) });
    const imported = page.waitForResponse(response => response.url().endsWith('/search-performance') && response.request().method() === 'POST');
    await page.locator('#growthImportButton').click(); assert.equal((await imported).status(), 200);
    await page.locator('#growthImportButton').waitFor({ state: 'visible' });
    await page.waitForFunction(() => !document.getElementById('growthImportButton').disabled);
  }
  assert.equal(await page.locator('#growthPerformanceResults img').count(), 0);
  assert.equal(await page.evaluate(() => window.INJECTED), undefined);
  const workflowChecks = [];
  for (const locale of Object.keys(copy)) {
    const before = requests.length;
    await page.selectOption('#growthLanguage', locale);
    assert.equal(requests.length, before);
    assert.equal(await page.locator('#growthStart').inputValue(), '2026-02-01');
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.locator('#growthModalOverlay .modal-panel').evaluate(el => { el.scrollTop = 0; });
      const heading = await page.locator('#growthTitle').boundingBox();
      const panel = await page.locator('#growthModalOverlay .modal-panel').boundingBox();
      assert.ok(heading.y >= panel.y && heading.y + heading.height <= panel.y + panel.height, 'Modal heading must be fully visible at scroll start');
      const overflow = await page.evaluate(() => ({ page: document.documentElement.scrollWidth > innerWidth + 1,
        panel: document.querySelector('#growthModalOverlay .modal-panel').scrollWidth > document.querySelector('#growthModalOverlay .modal-panel').clientWidth + 1 }));
      assert.equal(overflow.page, false); assert.equal(overflow.panel, false);
      await page.screenshot({ path: path.join(output, `performance-${locale}-${width}.png`) });
      workflowChecks.push({ locale, width, passed: true });
    }
  }
  await page.locator('#growthTab-comparison').click();
  await page.locator('#growthBefore').selectOption(String(beforeReport._id)); await page.locator('#growthAfter').selectOption(String(afterReport._id));
  const compared = page.waitForResponse(response => response.url().includes('/reports/compare?'));
  await page.locator('#growthCompare').click(); assert.equal((await compared).status(), 200);
  await page.waitForFunction(() => document.getElementById('growthComparisonResults').textContent.includes('Before title'));
  for(const status of ['fixed','stillPresent','newIssue','unavailable'])assert.ok((await page.locator('#growthComparisonResults .issue-comparison').textContent()).includes(await page.evaluate(key=>ReportLanguage.t(key)+' (1)',status)));
  await page.screenshot({ path: path.join(output, 'comparison-mobile.png') });
  await page.locator('#growthTab-export').click();
  await page.selectOption('#growthExportType', 'reports');
  const firstDownload = page.waitForEvent('download'); await page.locator('#growthExportButton').click();
  await (await firstDownload).saveAs(path.join(output, 'report-export-first.json'));
  await page.waitForFunction(() => !document.getElementById('growthNextExport').disabled);
  const nextDownload = page.waitForEvent('download'); await page.locator('#growthNextExport').click();
  await (await nextDownload).saveAs(path.join(output, 'report-export-next.json'));
  assert.equal((await api.User.findById(account._id)).scansToday, 4);
  assert.equal(await api.Report.countDocuments({ userId: account._id }), 6);
  assert.deepEqual(errors, []);
  await page.locator('#growthClose').click();
  copy.en[0] = 'Updated evidence guide';
  await page.evaluate(id => viewReportDetail(id), String(afterReport._id));
  const refreshed = page.waitForResponse(response => response.url().includes('/scan?') && response.url().includes('refresh=true'));
  await page.locator('#reportDetailModalContent [data-rescan-url]').click();
  const refreshedResponse = await refreshed;
  const refreshedResult = await refreshedResponse.json();
  assert.equal(refreshedResponse.status(), 200);
  assert.equal(refreshedResult.title, 'Updated evidence guide');
  assert.ok(refreshedResult.observedAt);
  assert.equal(new URL(refreshedResponse.url()).searchParams.get('projectId'), String(project._id));
  assert.equal(String((await api.Report.findById(refreshedResult.reportId)).projectId), String(project._id));
  assert.equal(await page.locator('#reportDetailModalOverlay').evaluate(el => el.classList.contains('open')), false);
  assert.equal((await api.User.findById(account._id)).scansToday, 5, 'One explicit fresh scan charges exactly one unit');
  assert.equal(await api.Report.countDocuments({ userId: account._id }), 7);
  Object.assign(process.env, { GSC_ENABLED: 'true', APP_ORIGIN: base, GSC_CLIENT_ID: 'browser-fixture-client', GSC_CLIENT_SECRET: 'browser-fixture-secret',
    GSC_TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64') });
  const googleRequests = [];
  googleHttp.request = async config => {
    googleRequests.push(config.url);
    if (config.url.endsWith('/token')) return { data: { access_token: 'fixture-private-access', refresh_token: 'fixture-private-refresh', token_type: 'Bearer', expires_in: 3600, scope: GSC_SCOPE } };
    if (config.url.endsWith('/revoke')) return { data: {} };
    if (config.url.endsWith('/sites')) return { data: { siteEntry: [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' }] } };
    return { data: { rows: [{ keys: ['Google fixture query'], clicks: 3, impressions: 1000, position: 9 }] } };
  };
  await page.route('https://accounts.google.com/**', route => {
    const url = new URL(route.request().url());
    return route.fulfill({ status: 302, headers: { location: `${base}/integrations/gsc/callback?state=${url.searchParams.get('state')}&code=fixture-code` }, body: '' });
  });
  await page.evaluate(() => openGrowthModal());
  await page.locator('#growthTab-performance').click();
  await page.locator('[name="growthSource"][value="google"]').check();
  await page.locator('#growthGoogleConnect').click();
  await page.waitForURL(url => url.origin === base && !url.hash, { timeout: 30000 });
  await page.waitForFunction(() => document.getElementById('growthGoogleProperties') && !document.getElementById('growthGoogleProperties').disabled);
  assert.equal(await page.evaluate(() => location.hash), '', 'OAuth code and state must be removed from browser history');
  await page.locator('#growthGoogleProperties').click();
  await page.locator('#growthGoogleProperty option[value="sc-domain:example.com"]').waitFor({ state: 'attached' });
  await page.selectOption('#growthGoogleProperty', 'sc-domain:example.com');
  await page.locator('#growthStart').fill('2026-02-01'); await page.locator('#growthEnd').fill('2026-02-28');
  const pulled = page.waitForResponse(response => response.url().endsWith('/search-performance/google'));
  await page.locator('#growthImportButton').click(); assert.equal((await pulled).status(), 200);
  await page.waitForFunction(() => document.getElementById('growthPerformanceResults').textContent.includes('Google fixture query'));
  const googleChecks = [];
  for (const locale of Object.keys(copy)) {
    const before = requests.length;
    await page.selectOption('#growthLanguage', locale); assert.equal(requests.length, before);
    assert.equal(await page.locator('#growthGoogleProperty').inputValue(), 'sc-domain:example.com');
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.locator('#growthModalOverlay .modal-panel').evaluate(el => { el.scrollTop = 0; });
      assert.ok(await page.locator('#growthModalOverlay .modal-panel').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await page.screenshot({ path: path.join(output, `google-${locale}-${width}.png`) });
      googleChecks.push({ locale, width, passed: true });
    }
  }
  assert.equal((await api.User.findById(account._id)).scansToday, 5);
  assert.equal(googleRequests.filter(url => url.endsWith('/token')).length, 1);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#growthGoogleDisconnect').click();
  await page.waitForFunction(() => document.getElementById('growthGoogleDisconnect').disabled);
  assert.equal((await api.User.findById(account._id).select('+gscGrant')).gscGrant, undefined);
  assert.ok((await api.Project.findById(project._id).select('+performanceCurrent')).performanceCurrent.includes('google-search-console-api'));
  assert.deepEqual(errors, []);
  await page.locator('#growthClose').click();
  await page.locator('#url').fill('https://example.com/expired');
  await page.locator('#keyword').fill('keep on expiry');
  const quotaBeforeExpiry=(await api.User.findById(account._id)).scansToday;
  await context.clearCookies();
  await page.locator('#scanBtn').click();
  await page.locator('#authModalOverlay.open').waitFor();
  assert.equal(await page.locator('#url').inputValue(),'https://example.com/expired');
  assert.equal(await page.locator('#keyword').inputValue(),'keep on expiry');
  assert.equal((await api.User.findById(account._id)).scansToday,quotaBeforeExpiry);
  assert.doesNotMatch(await page.locator('#result').textContent(),/Analysis Failure|Recover Result|quota/i);
  await page.evaluate(() => logoutUser(false));
  assert.equal(await page.locator('#growthModalOverlay').count(), 0);
  const summary = { passed: true, signedOutGate:true, loginRetainsForm:true, explicitPostLoginConfirmation:true, expiredSessionRetainsForm:true, publicSampleNoPrivateRequests:true, landingIndexEligible:true, stableComparisonUI:true, checks, pdfLocales: Object.keys(copy), scans: 5, freshRescanVerified: true, rescanProjectPreserved: true, consoleErrors: errors,
    workflowChecks, googleChecks, googleOAuthRoundTrip: true, googlePull: true, googleDisconnected: true,
    imports: 2, comparedReports: true, exportedBatches: 2, workflowQuotaCharged: 0,
    boundary: 'Real Chromium, HTTP APIs and isolated MongoDB. Website/PSI and Google authorization/API responses are controlled fixtures; no live provider verification is implied.' };
  await writeFile(path.join(output, 'results.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
} catch (error) {
  // Failures contain controlled fixture content, never account credentials.
  console.error(error.message);
  throw error;
} finally {
  await browser?.close();
  safeHttp.get = original.get;
  safeHttp.head = original.head;
  axios.get = original.psi;
  dns.lookup = original.lookup;
  googleHttp.request = original.googleRequest;
  api.scanCache.clear();
  await api.Report.deleteMany({ userId: account._id });
  await api.Project.deleteMany({ userId: account._id });
  await api.User.deleteOne({ _id: account._id });
  await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
}
