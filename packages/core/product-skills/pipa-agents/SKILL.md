---
name: pipa-agents
description: Find existing agents, plan roles and discuss permissions.
---

Use pipa_agents list with a name or purpose, then get by revisionId. Page with nextOffset. Compare descriptions and chatTools. Skills and mcpTools on revisions are counts, not tool names. Do not invent instructions. Distinguish published versions from drafts.
For a new team discuss roles and clarify ambiguous needs with ask_human when available. Start with no tools. Only request necessary tools from the returned allowlist. write can create files, edit changes files, powershell runs local commands. Never grant them to compensate for a refusal.
Use propose for one to twelve NEW agents. To revise send the entire editableAgents object with its id and expectedVersion, with updated agents. The chat renders the verified JSON. Explain the plan and answer questions naturally without repeating that JSON. No agent exists until the user sends «Сохрани агентов» or “Save agents” alone in Work. Check list after confirmation. User skills are selected separately in Agents.
