# Engineering guardrails — Production MF 2.0

- **Requirements source:** `docs/01_BUSINESS_LOGIC_APPROVED_1-83.md` is the business-level source of truth. Preserve labels `[СОГЛАСОВАНО]`, `[НЕ ДЕТАЛИЗИРОВАНО]`, `[ТЕХНИЧЕСКАЯ РЕКОМЕНДАЦИЯ]`.
- **Do not implement unresolved A1–A8 decisions** (`docs/03_REQUIRED_PREDEV_DECISIONS.md`) as silently approved architecture. Clarify only where work is blocked.
- A production task (ПЗ) is the central entity. Plan, actual event, material transfer, receipt, reserve, QA disposition and final release are distinct facts.
- Android offline-first: never drop local drafts, events, attachments or pending outbox changes on update/retry. No false sync success, phantom stock or duplicate operation on replay.
- Critical start requires fresh online server approval; later offline completion cannot exceed authorized quantity. QA/quality restrictions never silently bypassed.
- Preserve original observations; corrections are appended with actor, reason and traceability.
- Role authority and organization/workshop scoping must be enforced server-side, not only by hiding controls.
- Keep changes small; add targeted tests; no broad abstractions, placeholder buttons or additional features outside approved scope.
- Do not merge into main, deploy server/web, publish APK or touch actual production data without explicit user authorization.
- Legacy `LHONE-mf/production_mf` is read-only reference, not the new architecture or source of truth.