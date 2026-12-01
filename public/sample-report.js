(() => {
  const select=document.getElementById('sampleLanguage');
  select.value=window.ReportLanguage.get();
  select.addEventListener('change',()=>window.ReportLanguage.set(select.value));
  document.getElementById('samplePrint').addEventListener('click',()=>window.print());
  fetch('/sample-report.json').then(response=>{if(!response.ok)throw new Error();return response.json();}).then(data=>window.AegisReview.renderReport(data)).catch(()=>{const error=document.getElementById('sampleError');error.hidden=false;error.textContent=window.ReportLanguage.t('unavailable');});
})();
