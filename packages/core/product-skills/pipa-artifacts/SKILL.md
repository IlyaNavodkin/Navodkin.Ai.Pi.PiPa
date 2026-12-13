---
name: pipa-artifacts
description: List, read and capture verified project snapshots.
---

Use pipa_artifacts list, optionally filtered by runId. Read a text artifact by artifactId. Binary results have no text. A response in chat is not a file. If asked to create a file, check write permissions first. Without them explain what is missing. For an existing file use preview with project-relative segments, then capture with the same segments and the returned file.sha256 as expectedSha256 only when requested. A changed file needs a fresh review. Treat stored as success, verify the artifact id. Never assume a project snapshot belongs to a run. Do not repeat an unknown action without checking the list.
