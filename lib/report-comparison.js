import { restoreReportSnapshot } from './report-storage.js';
import { WorkflowError } from './workflow-errors.js';
import { findingIdentity } from './issue-identity.js';

const scores = ['seoScore', 'geoScore', 'aeoScore', 'eeatScore', 'trustScore', 'authorityScore', 'citationScore', 'overallAIVisibilityScore'];
const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
function pageUrl(value) { try { const url = new URL(value); url.hash = ''; return url.href; } catch { return null; } }
function checksFor(data) {
  const checks={...data.contentEvidence?.checks};
  for(const check of data.technicalMonitor?.checks||[])checks['technical.'+check.code]={...check,method:check.method||null};
  return checks;
}
function findingsFor(data) {
  const findings=[...(data.contentEvidence?.findings||[])];
  for(const check of data.technicalMonitor?.checks||[])for(const [elementId,passed] of Object.entries(check.elements||{}))if(passed===false)findings.push({
    code:'technical.'+check.code,elementId,params:{},evidence:{url:data.resolvedUrl,observed:elementId==='page'?check.evidence||check.code:elementId},priority:'High'
  });
  return new Map(findings.map(finding=>[findingIdentity(finding),finding]));
}
function checkKnown(check,data) {return check?.available!==false&&Boolean(check?.method)&&data.pageValidation?.limitedContent!==true;}
function resultFor(check,finding,data) {
  if(!checkKnown(check,data))return null;
  const element=finding.elementId||'page';
  if(check.elements&&Object.hasOwn(check.elements,element))return check.elements[element];
  return check.complete===true&&!data.contentEvidence?.findingsTruncated?true:null;
}

export function compareSavedReports(beforeReport, afterReport) {
  const before = restoreReportSnapshot(beforeReport), after = restoreReportSnapshot(afterReport);
  if (!before || !after) throw new WorkflowError('completeReportsRequired', 409);
  if (String(beforeReport._id) === String(afterReport._id)) throw new WorkflowError('differentReportsRequired');
  const url = pageUrl(before.resolvedUrl);
  if (!url || url !== pageUrl(after.resolvedUrl)) throw new WorkflowError('samePageRequired');
  if (String(beforeReport.projectId || '') !== String(afterReport.projectId || '')) throw new WorkflowError('sameProjectRequired');
  if (new Date(beforeReport.scanDate) > new Date(afterReport.scanDate)) throw new WorkflowError('reportOrderRequired');
  const comparable = Boolean(before.analysisVersion && before.analysisVersion === after.analysisVersion);
  const oldFindings=findingsFor(before),newFindings=findingsFor(after),oldChecks=checksFor(before),newChecks=checksFor(after);
  const codes=new Set([...Object.keys(oldChecks),...Object.keys(newChecks),...[...oldFindings.values(),...newFindings.values()].map(f=>f.code)]);
  const usable=code=>comparable&&checkKnown(oldChecks[code],before)&&checkKnown(newChecks[code],after)&&oldChecks[code].method===newChecks[code].method;
  const issueChanges=[...new Set([...oldFindings.keys(),...newFindings.keys()])].map(id=>{
    const old=oldFindings.get(id),current=newFindings.get(id),finding=current||old;
    let status='unavailable';
    if(usable(finding.code)){
      const oldResult=old?false:resultFor(oldChecks[finding.code],finding,before);
      const newResult=current?false:resultFor(newChecks[finding.code],finding,after);
      if(oldResult===false&&newResult===true)status='fixed';
      else if(oldResult===false&&newResult===false)status='stillPresent';
      else if(oldResult===true&&newResult===false)status='newIssue';
    }
    return {id,status,code:finding.code,elementId:finding.elementId||'page',finding,before:old||null,after:current||null,reason:status==='unavailable'?'checkComparisonUnavailable':null};
  });
  const checkComparisons=[...codes].map(code=>({code,available:usable(code),partial:usable(code)&&(!oldChecks[code].complete||!newChecks[code].complete),reason:usable(code)?null:'checkComparisonUnavailable'}));
  const identity = (report, data) => ({ id: String(report._id), savedAt: report.scanDate, observedAt: data.observedAt || null,
    title: data.title || '', analysisVersion: data.analysisVersion || null });
  const fields = ['title', 'metaDescription', 'wordCount', 'schemaCount'];
  const observations = fields.map(field => ({ field, before: before[field] ?? null, after: after[field] ?? null }))
    .filter(item => JSON.stringify(item.before) !== JSON.stringify(item.after));
  return { version: 2, url, before: identity(beforeReport, before), after: identity(afterReport, after), comparable,
    scores: scores.map(key => ({ key, before: finite(before[key]), after: finite(after[key]),
      delta: comparable && finite(before[key]) !== null && finite(after[key]) !== null ? after[key] - before[key] : null })),
    observations, findingsAvailable:checkComparisons.some(check=>check.available),issueChanges,checkComparisons,
    resolved:issueChanges.filter(x=>x.status==='fixed').map(x=>x.finding),
    added:issueChanges.filter(x=>x.status==='newIssue').map(x=>x.finding),
    persisting:issueChanges.filter(x=>x.status==='stillPresent').map(x=>x.finding),
    unavailable:issueChanges.filter(x=>x.status==='unavailable').map(x=>x.finding) };
}
