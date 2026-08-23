# Receipt scan regression fixtures

This directory holds fixtures for `npm run scan:regression`
(`scripts/scan-regression.ts`), the only place in this codebase that calls the
live Anthropic API. It is a manual, on-demand check — not part of `npm test`
or `npm run test:db`, and not run in CI.

## Convention

For each receipt image you want to regression-test, add two files with the
same base name:

```
<name>.<ext>              # jpg, jpeg, png, or pdf — the receipt image
<name>.expected.json       # the fields scan-regression.ts should assert on
```

Example:

```
tim-hortons.jpg
tim-hortons.expected.json
```

`<name>.expected.json` is a partial `Extraction` — only the keys you include
are checked, so you can assert on just the fields that matter for that
fixture:

```json
{
  "merchant": "TIM HORTONS #4821",
  "merchantNormalized": "Tim Hortons",
  "currency": "CAD",
  "jurisdiction": "ON",
  "total": 12.43,
  "taxes": [{ "type": "HST", "amount": 1.43 }]
}
```

The script diffs `merchant`, `merchantNormalized`, `currency`, `jurisdiction`,
`total`, and each entry in `taxes` (matched by `type`, comparing `amount`).
Numeric fields allow a small tolerance (0.01) for floating-point noise.

## No fixtures are committed yet

Real receipt images are PII/financial documents belonging to the team, not
generated test data, so none are checked into this repo. The team adds real
(or deliberately anonymized/sample) receipt images here as the pipeline goes
into use. Until then, `scan-regression.ts` finds no `*.expected.json` files
and exits cleanly with a "nothing to check" message.

## Running it

```sh
ANTHROPIC_API_KEY=sk-ant-... npm run scan:regression
```

Without `ANTHROPIC_API_KEY` set, the script prints a message and exits `0`
(skip, not failure) — it never calls the API without a key. With fixtures
present and a key set, it exits non-zero if any fixture's extraction doesn't
match its `*.expected.json`.
