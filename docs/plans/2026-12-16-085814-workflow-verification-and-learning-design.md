# Workflow verification and learning from missed defects — design

16 December 2026 · [Specification](../specifications/2026-12-16-085814-workflow-verification-and-learning-spec.md) · [Todo](../todos/2026-12-16-085814-workflow-verification-and-learning.md) · [Schema](../schemas/schema.dbml)

## 1. Architecture

Use one set of evidence for live decisions and later learning. Keep the launch decision synchronous and local to the selected workspace. Model reviews remain asynchronous. Neither the completion path nor the launch path depends on a background reviewer being online.

```mermaid
sequenceDiagram
  actor Owner
  participant UI as Run workflow
  participant Start as Launch service
  participant Store as SQLite
  participant Engine as Existing workflow
  participant Learn as Improvements
  UI->>Start: Preview launch intent
  Start->>Start: Inspect scope and required dependencies
  Start-->>UI: Readiness and affected checks
  opt Unresolved dependency
    UI-->>Owner: Explain consequence before Run
    Owner->>UI: Supply evidence, replace, narrow, defer or hold
  end
  alt Owner holds or input remains unresolved
    UI-->>Owner: Retain draft without launching
  else Owner starts with resolved preview
    UI->>Start: Intent, decisions and digest
    Start->>Start: Recheck identity and authorisation
    Start->>Store: Bind run and first snapshot atomically
    Start->>Engine: Dispatch existing first step
    Engine->>Store: Append scoped proof and decisions
    Engine->>Engine: Reconcile before Commit or completion
    Store->>Learn: Read committed observations
    Learn-->>Owner: Coverage, causes and proposed changes
  end
```

A new mandatory review node would duplicate work on clean runs. Prompt changes alone cannot enforce closure on a resumed run or a limit override. The chosen design changes the existing prompts and centralises their evidence checks in the server. Risks include prompt contamination, unreliable historical bases and over-classifying optional dependencies. Show each uncertainty and exercise it in local fixtures.

## 2. Boundaries and ownership

| Area | Change and test seam |
|---|---|
| Workflow builder, Run workflow and launch service | Preview the same resolved intent used by start. Keep owner drafts in the UI, validate decisions on the server and bind them only when starting. Test through HTTP and programmatic launch. |
| Workflow templates, store, seed and version fixtures | Version capability mappings alongside definitions. Diff recorded source, saved copy and proposed template. Preserve role bindings and immutable run definitions. Recheck the shipped version before bumping. |
| Run progress, step guidance and run engine | Pure scope selection and transition decisions. Compose the real prompt after resolving phase state. Give closing Review a fresh session and a two-part handoff within the same attempt. Do not count the evidence exchange as a new test loop. |
| Run store, audit and notes | Add three tables from the proposed schema. Reuse existing attempt/pass identity and verification notes. Preserve existing REPAIR, VERDICT and SUITE parsing. Extend equivalent checks to Verify by capability. |
| Improvement evidence, workflow jobs, team observations and scoring | Join by durable identities. Separate collection, prior evidence, current candidate and later feedback. Keep model scheduling out of the transaction that records a delivery. |
| Task view, Workflows and Teams | Use authorised paged projections. Link explanations back to the source check. Expose explicit deferrals, missed work, missing inputs and assessment status separately. |
| Benchmarks and proposals | Reuse existing holdout and evaluation lifecycle. Bind expected labels, checks and exclusions to frozen packet hashes. Never include labelled answers in the reviewer input. |

## 3. Data contracts

The [specification §§3–4 and 8](../specifications/2026-12-16-085814-workflow-verification-and-learning-spec.md) defines the fields and endpoints. Use closed, versioned payloads with exhaustive validation at both write and read time. Keep the following responsibilities distinct.

| Input | Output | Invariant |
|---|---|---|
| Resolved launch intent, safe file descriptors and draft decisions | Preview digest, readiness and dependency page | Canonical identity excludes display order and page number. A decision applies to an exact dependency version and check set. |
| Preview, task, run, requirement versions | quality_snapshots | One immutable row per run and ordinal. Record predecessor IDs and per-repository base identities. |
| Snapshot, actor and typed payload | quality_events | Same-run snapshot, ordered sequence, server-derived actor and idempotency identity. Events cover scope, dependency, initial review, reconciliation, check, finding, disposition, closure and assessment. |
| Origin, later finding, action, expected version | quality_links | Append one revision per decision. A canonical origin and defect key count once even with multiple corroborating sources. |
| Snapshots, events, links and current manifest | Decision plus reason codes, relevant IDs, effective verdict and next step | Pure reduction at a recorded evidence revision. Replay must reproduce the original as-of view. |

Untrusted terminal output cannot identify itself as owner input. Accept agent records through the existing scoped handoff mechanism with explicit version, run, step, attempt, pass and digest. Store a structured record separate from the human summary. Reject unknown references or multiple contradictory values for the same event. An absent or malformed closing record leaves work open. A receipt proves execution only to its stated scope.

## 4. Implementation order and recovery

1. Build preview and snapshot capture together. Reuse the existing request replay key. A stale preview returns a conflict and retains the draft. Recheck paths and identities after any authorised synchronisation and before launch side effects. If a post-checkout difference first appears before dispatch, suspend dispatch and renew the decision.
2. Add the requirement timeline and candidate manifests. Validate document paths on the correct host. Keep initial intent separate from plan updates. A committed and an uncommitted implementation with identical source bytes can share evidence only if all material inputs and provenance agree.
3. Implement reviewer and tester capabilities against synthetic pinned definitions. Exercise normal and combined roles plus late changes. Map closure to the existing loop and status model. Introduce template updates once all new step contracts work together.
4. Consume the same committed evidence in Workflows and Teams. Mark old packets with limited provenance. Deduplicate background jobs by evidence version. Recheck that version before accepting a model result. Keep stale results for audit only.
5. Link later findings with owner confirmation. Make projections reproducible by replay. Keep tests for concurrent confirmation, retraction during evaluation, owner correction, restart and cancellation.
6. Compare checker changes using deterministic local cases. Separate evidence extraction failures from incorrect reviewer judgements. Report cost and queue delays. No automatic changes to teams or workflows.

The server owns the launch and closure decision across UI, Assistant, API and automated entry points. Serialize the final state transition against concurrent writes. If inputs change before transition, return the affected check IDs and recompute. After restart resume outstanding prompts and evidence collection without double-dispatch. Prefer an explicit incomplete status over a fabricated successful record.

## 5. Local demonstration

Use a synthetic reporting application with a strict consumer and an overly friendly test double. Start with the consumer unavailable and the workflow set to autonomous decisions. The preview identifies the gap. Holding creates no run. After supplying the fixture, the owner can start. A test sends an unexpected report field and the strict fixture rejects it. A clean suite elsewhere cannot close the task. A repaired exchange passes, and the task closes without another mandatory round. In a separate historical fixture a later reviewer discovers the same fault. Confirming the link produces one attributed escape even after a second report. Replaying with a compatible contract must yield a clean delivery.

Keep these scenarios independent of the real workspace, real credentials and any external service. Record tests of owner deferral separately from evidence of compatibility.
