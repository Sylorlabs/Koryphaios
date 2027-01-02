/**
 * Critics are instructed to answer with a JSON report. Shown verbatim in the
 * critic thread it is an unreadable wall of braces, so a finished critic
 * message that matches the report shape is rendered as organized Markdown.
 * Anything that does not match stays exactly as the critic wrote it.
 */

type Rec = Record<string, unknown>;

const isRec = (value: unknown): value is Rec =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(str).filter(Boolean) : [];

/** Collapse text onto one line so it can sit inside a Markdown list item. */
const inline = (value: string): string => value.replace(/\s*\n\s*/g, ' ');

/** Returns Markdown for a critic JSON report, or null when `text` is not one. */
export function criticReportToMarkdown(text: string): string | null {
  const candidate = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/, '')
    .trim();
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!isRec(parsed)) return null;
  const verdict = str(parsed.verdict).toUpperCase();
  if ((verdict !== 'PASS' && verdict !== 'FAIL') || !Array.isArray(parsed.findings)) return null;

  const lines: string[] = [verdict === 'PASS' ? '## ✅ Verdict: PASS' : '## ❌ Verdict: FAIL'];

  const findings = parsed.findings.filter(isRec);
  if (findings.length > 0) {
    lines.push('', '### Findings');
    for (const finding of findings) {
      const severity = str(finding.severity).toUpperCase() || 'NOTE';
      const criterion = inline(str(finding.criterion));
      lines.push('', `**${severity}**${criterion ? ` · ${criterion}` : ''}`, '');
      const body = str(finding.finding);
      if (body) lines.push(body, '');
      const evidence = inline(str(finding.evidence));
      if (evidence) lines.push(`> Evidence: ${evidence}`);
    }
  }

  const unmet = strings(parsed.unmetCriteria);
  if (unmet.length > 0)
    lines.push('', '### Unmet criteria', '', ...unmet.map((c) => `- ${inline(c)}`));

  if (isRec(parsed.verifierAssessment)) {
    const status = str(parsed.verifierAssessment.status);
    const evidence = str(parsed.verifierAssessment.evidence);
    lines.push('', `### Verifier assessment${status ? `: ${status}` : ''}`);
    if (evidence) lines.push('', evidence);
  }

  const skills = (Array.isArray(parsed.skillReviews) ? parsed.skillReviews : [])
    .filter(isRec)
    .filter((s) => str(s.adherence) !== 'not-applicable');
  if (skills.length > 0) {
    lines.push('', '### Skill reviews', '');
    for (const skill of skills) {
      const impact = str(skill.qualityImpact);
      lines.push(
        `- **${str(skill.name) || 'skill'}**: ${str(skill.adherence)}${impact ? ` (${impact})` : ''}. ${inline(str(skill.evidence))}`,
      );
    }
  }

  const checks = strings(parsed.checksReviewed);
  if (checks.length > 0)
    lines.push('', '### Checks reviewed', '', ...checks.map((c) => `- ${inline(c)}`));

  return lines.join('\n');
}
