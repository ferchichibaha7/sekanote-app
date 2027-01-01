---
title: Diagrams and Charts
tags: [showcase, mermaid, charts]
source: claude
summary: A tour of every rich block sekanote renders.
---

# Diagrams and Charts

## Flowchart
```mermaid
flowchart LR
  A[Claude / GPT] -->|writes .md| V[(Vault folder)]
  H[You] -->|edit| V
  V -->|live watch| M{{sekanote}}
  M --> R[Rendered notes]
  M --> G[Graph]
  M --> T[Tags]
```

## Sequence
```mermaid
sequenceDiagram
  participant You
  participant Claude
  participant Vault
  You->>Claude: "Summarize this paper into my vault"
  Claude->>Vault: write Research/Paper.md
  Vault-->>You: appears instantly in sekanote
```

## Mindmap
```mermaid
mindmap
  root((sekanote))
    Notes
      Folders
      Tags
      Links
    Visuals
      Diagrams
      Charts
      Math
    AI
      MCP server
      Conventions
```

## Bar chart
```chart
type: bar
title: Notes written per month
labels: [Jul, Aug, Sep, Oct, Nov, Dec]
series:
  - name: By AI
    data: [12, 19, 27, 31, 44, 52]
  - name: By me
    data: [8, 11, 9, 14, 12, 18]
stacked: true
```

## Line / area chart
```chart
type: area
title: Knowledge growth
labels: [W1, W2, W3, W4, W5, W6, W7, W8]
series:
  - name: Notes
    data: [5, 9, 16, 22, 35, 41, 58, 73]
  - name: Links
    data: [2, 6, 14, 25, 41, 60, 88, 120]
```

## Doughnut
```chart
type: doughnut
title: Where notes come from
labels: [Claude, GPT, Me, Web clips]
series:
  - data: [45, 25, 20, 10]
```

## Radar
```chart
type: radar
labels: [Speed, Design, Linking, AI, Charts, Search]
series:
  - name: sekanote
    data: [9, 9, 8, 10, 9, 8]
  - name: Plain folder
    data: [6, 2, 1, 3, 0, 4]
```

## CSV table
```csv
Feature, Status, Priority
Live preview, done, high
Graph view, done, high
MCP server, done, high
Sync, planned, medium
```

## Math
Inline: $e^{i\pi} + 1 = 0$. Block:

$$
\text{score}(q,d) = \sum_{t \in q} \text{tf}(t,d)\cdot\log\frac{N}{\text{df}(t)}
$$

## Callouts
> [!note] A note
> Callouts accept **markdown** inside.

> [!warning] Careful
> Something to watch out for.

> [!success] Shipped
> It works!

## Code
```rust
fn main() {
    println!("hello from sekanote");
}
```

==Highlighted text== and a footnote[^1].

[^1]: Footnotes work too.

## Related
- [[Welcome]]
- [[Showcase/Project Plan]]
