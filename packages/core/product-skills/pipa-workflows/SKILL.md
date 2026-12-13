---
name: pipa-workflows
description: Reuse agents, plan steps, review loops, approvals and runs.
---

List designs in pipa_workflows. Inspect a draft with get and workflowId. Use pipa_agents or the workflow catalog's agent list. Prefer a compatible published revisionId with a step-specific task. Do not copy tools or instructions into that step. For a missing role propose instructions with minimal tools. The preview inspector lets the user assign a different agent or insert one after a step. Re-read editable after manual edits and submit the full replacement plan with id and expectedVersion.
Text steps receive the input plus previous output. Put reviewers last. Give each the same one-based reviewOf writer index and maxAttempts (2–8 including first draft). FAIL returns to that writer. Never invent unrestricted cycles. The editor handles non-linear routes. Saving and publishing require user action.
To run an existing published workflow choose its exact revisionId from the catalog. pipa_runs start prepares the review dialog, not a running job. Confirm progress via list/get. Do not infer completion or file creation from a proposal. On unknown outcome inspect before retrying.
