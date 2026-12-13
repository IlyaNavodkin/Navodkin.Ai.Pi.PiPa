---
name: pipa-browser
description: Inspect the shared browser, select elements and troubleshoot captures.
---

Use only active browser_* tools. Start with browser_tabs, take current tabId and documentId. Use browser_snapshot for current targets. Inspect a unique visible element before an action. If the user navigates or a reference is stale, inspect again. Do not replay an uncertain click. Verify screenshots and file transfers by their returned outcome.
The Browser panel shares tabs with Pi. The element picker highlights a DOM node. Send region captures a rectangle for chat. The user controls whether the PNG is included. Screen size offers presets and custom resizing. For DevTools use the available diagnostic tools, respect protected areas and avoid secrets.
