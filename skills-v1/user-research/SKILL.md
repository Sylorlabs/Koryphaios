---
name: user-research
description: Plan, conduct, and synthesize evidence about users, operators, needs, context, and behavior before consequential decisions. Use when the task requires user research, interviews, field study, inclusive recruitment, or qualitative research synthesis.
---

# User research

Start from the decision and uncertainty, not from a favorite method. State what is already known, what is assumed, what would change the decision, and whether existing research, support evidence, telemetry, artifacts, or prior studies can answer the question before collecting anything new. Choose observation/contextual work, interviews, diary studies, surveys, artifact analysis, or mixed evidence to fit the claim.

Recruit for differences capable of changing the decision rather than generic demographic variety. Include disabled people/access needs when relevant and avoid research logistics that silently exclude the population of interest. Establish consent, recording, retention, access, and participant-data constraints before collection.

Prefer questions and observations about actual behavior, context, workarounds, decisions, and artifacts over leading solution validation or unsupported hypotheticals. When hypothetical questions are necessary, label their evidential limits. During synthesis, keep raw observation/quote, interpretation, implication, and product decision separate; preserve contradictions, disconfirming cases, and uncertainty.

A complete research plan includes the decision-linked research plan, a discussion or observation guide, and a reusable evidence-synthesis template. Define how each artifact carries consent, source identity, observation-to-finding traceability, contradictions, sample limits, and confidence so required deliverables do not collapse into an unsupported summary.

Do not turn small qualitative samples into prevalence claims or fabricate personas, quotes, consensus, or findings. Use `usability-evaluation` for task performance on a specific design; use quantitative/statistical practice when population estimates or causal effects are the claim.

## When to use and when not to

- Use when a consequential product, workflow, or policy decision depends on what people actually do, need, or work around, and current evidence cannot settle it.
- Do not use for task-performance testing of a specific design (that is `usability-evaluation`), population prevalence or causal-effect claims (quantitative practice), or when existing support, telemetry, or prior studies already answer the decision question.

## Workflow

1. **Frame the decision.** Write the decision, the uncertainty that blocks it, what evidence would change the choice, and what is already known or assumed. Reuse existing research and artifacts before recruiting anyone.
2. **Choose the method to fit the claim.** Observation or contextual inquiry for situated behavior and workarounds; interviews for motives, decisions, and recalled episodes; diary studies for behavior spread over time; artifact analysis for traces people already produce. Match recruitment to differences that could change the decision, including access needs when relevant.
3. **Set the ethics and logistics constraints first.** Consent, recording, retention, access, and participant-data handling agreed before collection, with logistics that do not silently exclude the population of interest.
4. **Ask about behavior, not solutions.** Prefer questions anchored in a recent real episode, the artifacts used, and the workarounds applied. Label any hypothetical question as hypothetical and limit what it can prove.
5. **Synthesize in separate layers.** Keep raw observation or quote, interpretation, implication, and product decision in distinct fields; preserve contradictions, disconfirming cases, and uncertainty rather than averaging them away.
6. **Report traceably.** Every finding links back to its source observations and states sample limits and confidence. Name what the evidence cannot support.

## Worked example

A synthesis row that keeps the layers separate:

| Layer | Content |
|---|---|
| Observation | "I export the report to a spreadsheet every Friday because the in-app filter resets when I switch accounts" (participant P3, screen-shared session) |
| Interpretation | Hypothesis: the workaround compensates for a missing cross-account filter for this participant; the observed weekly repetition does not establish frequency in the population |
| Implication | Persisted filters might remove this workaround; test whether spreadsheet export also serves an unobserved reporting or approval need |
| Decision | Compare a filter-persistence change with onboarding guidance and continue only if evidence shows it removes the workaround without harming the reporting task; look for disconfirming cases in other relevant roles |

Candidate interview questions, against real episodes rather than opinions: "Walk me through the last time you prepared the weekly report, from opening the tool to sending it." "Show me the file you actually sent." "What did you do when the filter reset?" Contrast with the weaker form: "Would you use a saved-filters feature?" which invites agreement about a hypothetical and proves little.

## Anti-patterns

| Temptation | Why it fails | Do instead |
|---|---|---|
| Recruiting for generic demographic variety | Differences that cannot change the decision add cost without evidence | Recruit for differences tied to the decision uncertainty |
| Asking whether people would use the proposed solution | Hypothetical agreement is not evidence of need or behavior | Ask about the last real episode and the artifacts used |
| Turning five interviews into "most users" | Small qualitative samples cannot support prevalence claims | State the sample, its limits, and the confidence the claim earns |
| Smoothing contradictions into consensus | Disconfirming cases are often the decision-relevant signal | Preserve contradictions and report them with the finding |
| Fabricating a persona or quote to fill a gap | Invented evidence misleads the decision it decorates | Mark the gap and collect, or report the finding as unsupported |

## Completion checklist

- [ ] Decision, blocking uncertainty, and what would change the choice are written before recruitment
- [ ] Existing evidence was checked and ruled in or out before collecting anything new
- [ ] Method fits the claim, and recruitment targets decision-relevant differences including access needs
- [ ] Consent, recording, retention, and participant-data constraints set before collection
- [ ] Questions anchored in real episodes and artifacts; hypotheticals labeled with their limits
- [ ] Synthesis keeps observation, interpretation, implication, and decision separate
- [ ] Contradictions, disconfirming cases, sample limits, and confidence stated; no prevalence claim from a small sample

[Sources](references/sources.md).
