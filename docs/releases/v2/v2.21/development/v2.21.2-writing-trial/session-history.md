# Writing trial history

2026-12-19. Reviewed the prior baseline and evaluator. Prepared 16 synthetic editing cases, eight controls and a separate format pilot. Reviewer availability and backend qualification remain unresolved. No raw output or ballots were collected. The [outcome](outcome.md) records HOLD. Verification and phase commit pending. No CI impact.

## Evidence reconciliation on 2026-12-20

Independent review matched the [outcome](outcome.md) to 0 of 2 pilot attempts and 0 of 48 held-out attempts. Both arms have zero editing pairs and zero clean controls. There is no raw ledger to score. HOLD follows from missing model qualification and blinded review. The local endpoint at 127.0.0.1 port 11434 refused a read-only inventory request. T001 remains open. No model was started.

The older external receipt did not match the current protocol. A new protocol-only receipt was created outside Git on 2026-12-20 at 22:33:03 UTC before any generation. Its SHA-256 is `d2458e4053d6b69e7131413c113f8f335178772643a19887a0cee4e980c05f9c`. It binds the Windows protocol bytes recorded in the outcome, system and input digests, orderings and decoding settings. It cannot establish a freeze before the December 19 stop. Keep this receipt private because it includes the label mapping. A separate dated qualification record must still pin model, runtime, endpoint and reviewer.

From this directory, `python -B test_verify_trial.py` passed three synthetic groups. A temporary CLI exercise verified a two-record pilot, 24 blinded pairs and refusal of an overwrite, an incomplete ledger and a repeated case. No synthetic output counts as a trial result. This release-local verifier changes no product dependency or CI job. Phase commit pending T001.

### Offline verification

Use [verify_trial.py](verify_trial.py) with the private receipt path as its positional argument. Only use `--freeze` for a new preregistration. Run `--ledger FILE --pilot` on the two pilot records and independently inspect both for a single answer before opening held-out collection. Stop on failure. Keep the attempt ledger append-only outside Git. Record the pilot first, followed by all 48 held-out attempts in generation order. The [synthetic checks](test_verify_trial.py) show the JSON Lines fields. Use `--ledger FILE --blind OUTPUT` only after qualification and collection. Give the reviewer only the new output file. Verify counters, runtime identity and raw outputs independently before scoring. The tool checks recorded values and never authenticates the host or assigns a preference.
