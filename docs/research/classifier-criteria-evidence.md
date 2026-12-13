# Classifier criteria evaluation: evidence and limits

## Summary

This pilot did not show that experimental wording improves Bifrost routing. It supports keeping the shipped criteria for now. It does not validate their accuracy or justify calling them data-driven in an accuracy sense.

## Method

- Compared shipped `DEFAULT_CLASSIFIER_CRITERIA` in [`config.ts`](../../config.ts) with an experimental variant. Both used the same model, prompts, previous exchanges, and classifier instructions.
- Dataset: [Weflayr LLM Routing Corpus](https://huggingface.co/datasets/Weflayr/routing-corpus/tree/d259827aa6e347643d1cd5c77a4c55e603c2703a), revision `d259827aa6e347643d1cd5c77a4c55e603c2703a` ([README](https://huggingface.co/datasets/Weflayr/routing-corpus/raw/d259827aa6e347643d1cd5c77a4c55e603c2703a/README.md)). The dataset is MIT licensed. It has 1,177 requests: 808 SOPBench, 278 tau2, and 91 anonymized production requests. It includes conversations, tool definitions, model answers, costs, three LLM-judge verdicts, and existing Jev and Auto Router outputs. The pilot excluded production requests.
- Used 12 held-out tau2 requests from cross-validation split 1: four each from airline, retail, and telecom. Each had an eligible previous user/assistant exchange. We made 24 sequential calls to Pi-native `typesafe/jev-latest`. No prompts or exchanges are reproduced here.
- The pilot used these experimental criteria:

  ```text
  quick: Explain a known fact or look up a specific setting; bounded, reversible, obvious work such as formatting or a small mechanical edit. Not complex debugging, architecture, or security analysis.
  general: Investigate logs, compare behavior, or trace a routine issue; normal implementation, tests, API changes, or moderate reasoning with clear scope. Not purely mechanical or unusually ambiguous and consequential work.
  frontier: Diagnose a difficult failure involving concurrency, security, or unclear root cause; complex debugging, architecture, high ambiguity, or high consequence. Not routine bounded edits.
  ```

  The quick and general text matched the local experimental configuration at the time. The frontier text differed slightly: the local configuration said “high-consequence work.” These results apply only to the text shown above.
- Used proxy models to estimate a tier target: quick = DeepSeek V4.1 Flash, general = GPT-6 Luna, and frontier = GPT-6.1 Sol. These models overlap Bifrost tier pools, but they do not define exact tier equivalents.
- For each request, the proxy target was the first tier in that order whose model received a majority-of-three judge score of at least 0.5 against Claude Opus 5.5. Scores were better = 1, same = 0.5, and worse = 0. Failed or incomplete outputs scored 0. This is an ordinal proxy, not a cost calculation or ground truth. Targets: 9 quick, 3 general, and 0 frontier.

## Results

| Criteria | Raw tier outputs matching proxy targets |
|---|---:|
| Shipped | 9/12 |
| Experimental | 10/12 |

Eleven of twelve tier predictions were unchanged. One changed (`tau2/airline/4`): shipped predicted quick at confidence 0.35; experimental predicted general at confidence 0.43. Both were below the local `minConfidence` value of 0.5. The local fallback was `regex`, but the pilot did not run Bifrost’s routing pipeline or regex fallback. It therefore found no accepted route change and did not measure effective route agreement.

TypeSafe reported cost `$0` with `costFromProvider=false`. The provider did not confirm the balance impact.

## Limits and recommendation

Twelve requests from one benchmark family cannot establish accuracy or generalization. The proxy model map is approximate. The judge-derived targets are noisy, imbalanced, and contain no frontier examples. The pilot also did not test end-to-end routing or fallback behavior.

Keep the shipped criteria unless a larger, representative evaluation with stronger labels supports a change. Current evidence only shows that wording can occasionally change raw classifier output. It does not show that the experimental variant improves accepted routes.

## Sources

- [Weflayr LLM Routing Corpus](https://huggingface.co/datasets/Weflayr/routing-corpus/tree/d259827aa6e347643d1cd5c77a4c55e603c2703a) and [dataset README](https://huggingface.co/datasets/Weflayr/routing-corpus/raw/d259827aa6e347643d1cd5c77a4c55e603c2703a/README.md): dataset contents, license, and evaluation method.
- [`config.ts`](../../config.ts): shipped `DEFAULT_CLASSIFIER_CRITERIA`.
- [`classifier-semantics.ts`](../../classifier-semantics.ts): classifier instructions for current-prompt and previous-exchange use.
