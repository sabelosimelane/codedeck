# Next prompt suggestions — Integration checklist

**Date:** 2026-12-26

**Spec:** [Next prompt suggestions](../specifications/2026-12-26-115529-next-prompt-suggestions-spec.md)

**Status:** Tracking — not a phase gate. No live checks have been performed as part of this specification.

> These optional confirmations cover behavior outside this repository. They do not block any implementation phase or local acceptance. The [todo](../todos/2026-12-26-115529-next-prompt-suggestions.md) contains the local checks.

## 1. Before live use

- [ ] **CodeDeck owner** records the provider, model, destination, permitted data, scope and duration of the exercise. Obtain explicit authorization before handling credentials, incurring charges, sending private context or releasing externally.
- [ ] **Integration tester** prepares a disposable project with invented prompts and harmless markers. Use an isolated terminal with no access to real work or production. Record test date, client and CLI versions, configuration type and a sanitized result. Never copy credentials or real conversations into the evidence.

## 2. Inbound conversation evidence

**Owner:** Integration tester. For each installed CLI compare the original objective, recent exchanges, latest request and final reply with a known example. Verify that the advisor receives no project instruction fields and that large or unreadable project instruction files do not affect suggestions. Try two tabs sharing a folder, a long paste, a context reset, an interrupted turn, a permission request and a resumed conversation.

- [ ] **Claude Code** retains native hints with CodeDeck off. With CodeDeck enabled, unaccepted hints do not appear in user messages.
- [ ] **Codex** identifies the correct thread and final answer, excluding progress commentary.
- [ ] **Cursor** binds the exact conversation when two tabs share the same working directory.
- [ ] **Antigravity** supplies the original request and final reply even after a long sequence of tool outputs.
- [ ] **OpenCode** distinguishes prompt echoes, completed replies and separate resumed sessions.
- [ ] **Muse** keeps progress and status lines out of the user and assistant exchanges.
- [ ] **Kiro** ignores prompt markers inside old replies and waits for the actual completed turn.
- [ ] **Aider** distinguishes drafts and redraws from submitted prompts.
- [ ] **Remote host owner**, where applicable, verifies that conversation identity and model destination belong to the intended locations. Confirm that an unavailable host never causes a same-named local project to be used.

## 3. Outbound advisor integration

- [ ] **Advisor owner** verifies the selected model, handling of received text, retention expectations and cost for each intended provider. Confirm that the invocation returns one suggestion or an explicit decline.
- [ ] **Custom agent owner** reviews the exact executable, literal arguments, stdin and stdout contract. Confirm that the invocation cannot edit the checkout, initiate workflows, invoke tools, approve requests or write terminal input. Verify cancellation and cleanup without invoking another agent.
- [ ] **Integration tester** confirms with disposable examples that disabled and incomplete sessions generate no model call. Change tabs or type during a slow response. Confirm that no late text appears in another pane or interrupts the draft.

## 4. Rollout record

- [ ] **CodeDeck owner** records each tested combination as verified, failed or unverified. Keep version-specific limitations visible. Confirm ordinary input remains usable with the affected switch off.
- [ ] **Release owner** obtains separate release approval if shipping is requested. The presence of this checklist grants no deployment or production access.

| Date | Terminal and version | Advisor, model and mode | Scenario | Outcome | Sanitized evidence | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| — | — | — | No live exercise yet | Unverified | — | — |
