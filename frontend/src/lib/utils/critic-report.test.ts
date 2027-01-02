import { describe, expect, test } from 'bun:test';
import { criticReportToMarkdown } from './critic-report';

const report = {
  verdict: 'FAIL',
  findings: [{ severity: 'major', evidence: 'a.ts:10', criterion: 'AC1', finding: 'Null deref.' }],
  checksReviewed: ['bun test'],
  unmetCriteria: ['AC1'],
  verifierAssessment: { status: 'supported', evidence: 'Tests cover it.' },
};

describe('criticReportToMarkdown', () => {
  test('renders a JSON report as Markdown sections', () => {
    const md = criticReportToMarkdown(JSON.stringify(report))!;
    expect(md).toContain('Verdict: FAIL');
    expect(md).toContain('**MAJOR** · AC1');
    expect(md).toContain('> Evidence: a.ts:10');
    expect(md).toContain('### Unmet criteria');
    expect(md).toContain('- bun test');
    expect(md).not.toContain('{');
  });

  test('accepts a fenced json block', () => {
    expect(criticReportToMarkdown('```json\n' + JSON.stringify(report) + '\n```')).toContain(
      'Verdict: FAIL',
    );
  });

  test('leaves prose, partial JSON and unrelated JSON alone', () => {
    expect(criticReportToMarkdown('PASS')).toBeNull();
    expect(criticReportToMarkdown('{"verdict":"PASS","findi')).toBeNull();
    expect(criticReportToMarkdown('{"foo":1}')).toBeNull();
  });
});
