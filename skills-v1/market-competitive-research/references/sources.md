# Source map

`market-competitive-research` is individually authored for V1; empirical qualification is tracked separately in the audit/evaluation ledger. These sources bound its market-evidence hierarchy, company/industry fact verification, current pricing/product evidence, and skill/eval design. Refresh all current product, pricing, financial, and market-statistic claims at task time.

## Qualification basis

- Package authorship is independent from empirical qualification; the audit/evaluation ledger is authoritative for qualification status.
- Hierarchy: broader research; narrower children market-strategy, marketing-strategy, pricing-monetization, procurement-vendor-evaluation.
- Routing: five positive, five near-neighbor negative, three compound/ambiguous, and three adversarial held out cases through the real resolver.
- Full-task evaluation: two individual scenarios with six falsifiable checks, same-model skill/no skill pairing, regression retention, and blind semantic judging.
- Source discipline: authoritative/spec/reference sources outrank community patterns when they conflict; runtime evidence outranks examples for behavioral claims.

## Maintained sources

- **SBA market research guide**: https://www.sba.gov/business-guide/plan-your-business/market-research-competitive-analysis
  - Type: `official-docs`
  - Scope: U.S. Small Business Administration market research and competitive-analysis guidance as available 2026-09-05.
  - Use: customer/market questions, competitive analysis, demand, barriers, and evidence framing for business decisions.
  - Verified: 2026-09-05; refresh after 180 days.

- **SEC EDGAR data APIs**: https://www.sec.gov/search-filings/edgar-application-programming-interfaces
  - Type: `official-data`
  - Scope: SEC submissions and XBRL data access for public-company filings as available 2026-09-05.
  - Use: source-of-record public-company filings and reported financial facts; filings do not independently validate marketing claims.
  - Verified: 2026-09-05; refresh after 90 days.

- **U.S. Census Economic Census data**: https://www.census.gov/programs-surveys/economic-census/data.html
  - Type: `official-data`
  - Scope: 2022 Economic Census tables/APIs and 2026 release state as inspected 2026-09-05.
  - Use: official U.S. industry establishment, employment, payroll, revenue, and NAICS evidence where the category/geography actually matches the market question.
  - Verified: 2026-09-05; refresh after 180 days.

- **Agent Skills specification**: https://agentskills.io/specification
  - Type: `spec`
  - Scope: portable Agent Skills format as available 2026-09-05.
  - Use: discriminating discovery metadata and progressive disclosure.
  - Verified: 2026-11-03; refresh after 90 days.

- **OpenAI skill creator reference**: https://github.com/openai/skills/blob/49f948faa9258a0c61caceaf225e179651397431/skills/.system/skill-creator/SKILL.md
  - Type: `reference-implementation`
  - Scope: Historical public OpenAI skill creator reference at immutable commit `49f948faa9258a0c61caceaf225e179651397431`; repository archived 2026-12-31.
  - Use: specific trigger descriptions, scoped resources, and iteration informed by real use and testing.
  - Verified: 2027-01-02, claim relevance of the pinned historical source; refresh after 60 days.
  - Limit: This frozen reference describes skill authoring patterns, not current maintenance, actual Kory routing or qualification, or authority specific to a domain.

## Interpretation rules

- Use first-party docs/pricing for current product facts, filings/audited reports for reported company facts, and official statistics for compatible market measures.
- Treat vendor positioning, customer logos, case studies, and benchmark claims as first-party assertions unless independently corroborated.
- Normalize price units, plan scope, included usage, overage, commitment, geography, and as-of date before comparing economics.
- Treat reviews, traffic, search interest, stars, social activity, and job postings as proxies, not direct proof of market share or customer satisfaction.
- Preserve unknowns and source conflicts explicitly; never turn mismatched category data into precise TAM or adoption claims.
