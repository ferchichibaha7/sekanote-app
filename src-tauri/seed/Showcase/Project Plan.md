---
title: Project Plan
tags: [project, planning, showcase]
source: gpt
status: active
summary: Example of an AI-generated project note with a gantt chart.
---

# Project Plan

```mermaid
gantt
  title sekanote roadmap
  dateFormat YYYY-MM-DD
  section Core
  Vault + editor      :done,   a1, 2026-12-01, 10d
  Graph + search      :active, a2, after a1, 7d
  section AI
  MCP server          :        a3, after a1, 5d
  Auto-tagging        :        a4, after a3, 7d
```

## Milestones
- [x] Vault indexing in Rust
- [x] Live preview with diagrams
- [ ] Plugin system
- [ ] Mobile companion

## Related
- [[Diagrams and Charts]]
- [[Welcome]]
- [[Ideas/Future Features]]
