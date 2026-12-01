// Explicit DOM IDs are preferred; otherwise identify the observed resource/text
// and its occurrence. Do not use changing evidence prose as issue identity.
export function findingIdentity(finding) {
  return JSON.stringify([finding.code, finding.elementId || finding.params?.elementId ||
    finding.params?.src || finding.params?.target || finding.params?.heading || 'page']);
}
