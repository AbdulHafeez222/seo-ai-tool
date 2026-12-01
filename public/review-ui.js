(() => {
  const t=(key,params)=>window.ReportLanguage.t(key,params);
  const e=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const value=score=>typeof score==='number'&&Number.isFinite(score)?`${score}/100`:t('unavailable');
  const checkLabel=code=>t('check_'+String(code).replace(/^technical\./,''));
  let current=null;
  function topFixes(data) {
    const source=Array.isArray(data.topFixes)?data.topFixes:(data.contentOptimizer?.priorityRoadmap||[]).filter(x=>x.action).map(x=>({...x,whatToChange:x.action}));
    const seen=new Set();
    return source.filter(fix=>{const id=fix.id||JSON.stringify([fix.code,fix.url,fix.evidence]);if(!fix.whatToChange||seen.has(id))return false;seen.add(id);return true;}).slice(0,3);
  }
  function renderReport(data) {
    current=data;
    const section=document.getElementById('topFixesCard'),guide=document.getElementById('scoreGuideCard');
    if(!data){if(section)section.hidden=true;if(guide)guide.hidden=true;return;}
    if(section){
      section.hidden=false;
      const fixes=topFixes(data);
      section.innerHTML=`<h2>${e(t('topFixes'))}</h2>${fixes.length?`<ol class="fix-list">${fixes.map(fix=>{
        const technical=String(fix.code).startsWith('technical.');
        const action=technical?fix.whatToChange:t(fix.code,fix.params||{});
        return `<li><article><h3>${e(checkLabel(fix.code))}</h3><dl><dt>${e(t('affectedUrl'))}</dt><dd><bdi>${e(fix.url)}</bdi></dd><dt>${e(t('observedEvidence'))}</dt><dd><bdi>${e(fix.evidence)}</bdi></dd><dt>${e(t('whatToChange'))}</dt><dd>${e(action)}${fix.draft?`<p>${e(t('reviewDraft'))}</p><blockquote dir="auto">${e(fix.draft)}</blockquote>`:''}</dd><dt>${e(t('howToVerify'))}</dt><dd>${e(t(technical?'verifyTechnical':fix.verificationKey||'verify_'+fix.code))}</dd></dl></article></li>`;
      }).join('')}</ol>`:`<p>${e(t('noSupportedFixes'))}</p>`}`;
    }
    if(guide){
      guide.hidden=false;
      guide.innerHTML=`<h2>${e(t('scoreName'))}: ${e(value(data.overallAIVisibilityScore))}</h2><p>${e(t('scoreOverall'))}</p><p>${e(t('resultBasis'))}</p><details><summary>${e(t('scoreGuide'))}</summary><dl>${[['scoreSeo','seoScore','explainSeo'],['scoreAeo','aeoScore','explainAeo'],['scoreEeat','eeatScore','explainTrust'],['scoreGeo','geoScore','explainGeo'],['scoreAuthority','authorityScore','explainAuthority'],['scoreTrust','trustScore','explainTrust'],['scoreProfile','citationScore','scoreOverall']].map(([label,key,description])=>`<dt>${e(t(label))}: ${e(value(data[key]))}</dt><dd>${e(t(description))}</dd>`).join('')}</dl></details>`;
    }
  }
  function comparisonHTML(data){
    const changes=data.issueChanges||[];
    return `<section class="issue-comparison"><h3>${e(t('issueChanges'))}</h3><p>${e(t('optionalSearch'))}</p>${['fixed','stillPresent','newIssue','unavailable'].map(status=>{
      const items=changes.filter(x=>x.status===status);
      return `<h4>${e(t(status))} (${items.length})</h4>${items.length?`<ul>${items.map(item=>`<li><strong>${e(checkLabel(item.code))}</strong><p>${e(t('affectedUrl'))}: <bdi>${e(item.finding?.evidence?.url||data.url)}</bdi></p><p>${e(t('observedEvidence'))}: <bdi>${e(item.finding?.evidence?.observed)}</bdi></p>${status==='unavailable'?`<p>${e(t('checkComparisonUnavailable'))}</p>`:''}</li>`).join('')}</ul>`:''}`;
    }).join('')}<details><summary>${e(t('checkAvailability'))}</summary><ul>${(data.checkComparisons||[]).map(check=>`<li>${e(checkLabel(check.code))}: ${e(t(!check.available?'checkComparisonUnavailable':check.partial?'comparisonPartial':'comparisonReady'))}</li>`).join('')}</ul></details></section>`;
  }
  window.AegisReview={renderReport,comparisonHTML,topFixes,clear:()=>renderReport(null)};
  window.addEventListener('report-language-change',()=>{if(current)renderReport(current);});
})();
