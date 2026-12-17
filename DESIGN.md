# mate design

The look of `mate ui`, the live page beside the terminal. Agreed 2026-12-17 from the mockup in `docs/design/2026-12-17-mate-ui-mockup.html` (open it in a browser: it plays a fake fleet).

## Who and why

- **User:** the person running mate, all day, usually on a second monitor or a pinned tab.
- **Job:** see at a glance what the crew is doing and answer what needs them, without reading terminals.
- **Value moment:** answering a decision on the page and watching that crew member's face go back to work.

## Look: Mono, alive

- Black and white. The only colours are the crew members' faces and red for "needs you".
- Light and dark follow the system, with a toggle.
- Calm by default. Motion only when something real happens, never for decoration.

## Tokens

| Token | Light | Dark |
|---|---|---|
| `--bg` | `#ffffff` | `#0a0a0a` |
| `--fg` | `#0a0a0a` | `#f5f5f5` |
| `--card` | `#ffffff` | `#111111` |
| `--line` | `#e8e8e8` | `#242424` |
| `--muted` | `#5c5c5c` | `#a3a3a3` |
| `--soft` (bubbles, brief) | `#f4f4f4` | `#1a1a1a` |
| `--prop` (role props) | `#0a0a0a` | `#e8e8e8` |
| `--accent` ("needs you" only) | `#e5484d` | `#e5484d` |

Face colours, given in order to crew members: `#f2a65a`, `#7cc6a4`, `#8fb3f0`, `#d99ad8`, `#e8d46a`, `#f08f8f`, `#9ad2e0`. A crew member keeps its colour for its whole life.

- **Type:** Geist for everything; Geist Mono only for file paths and code.
- **Radius:** cards 14px, controls 10px, pills 999px.
- **Spacing:** sections 36px apart; cards 16px by 18px inside, 12px apart.
- **Icons:** inline SVG, 24px grid, 2px stroke, round caps.

## Motion

| Token | Value | Used for |
|---|---|---|
| `--t1` | 160 ms | press states |
| `--t2` | 280 ms | state changes, sheet, toast, text ticks |
| `--t3` | 520 ms | cards entering and leaving, progress |
| `--ease` | `cubic-bezier(.2,.8,.2,1)` | everything |

- New crew member: slides in. Merged or closed: folds away and appears in Activity.
- New decision: drops in, with one soft chime (mutable, remembered).
- `prefers-reduced-motion`: animations collapse to instant changes; idle loops stop.

## Crew faces

A face is a rounded square in the crew member's colour. Its expression is its status, and its prop is its role.

| Status | Face |
|---|---|
| Working | eyes read side to side, blink |
| Waiting on you | looks up, "o" mouth, waves |
| Ready | smiles, hops twice |
| Failed | X eyes, one shake |
| Queued | sleepy, faded |

Props: designer beret, debugger magnifier, enduser phone, reviewer glasses, researcher book, backend headphones. A role without a prop shows the bare face.

## Page

1. **Message mate:** one box that sends text to the lead, as if typed in its terminal.
2. **Needs you:** decisions, each with Approve and a free-text answer. Empty state: "Nothing needs you. The crew will ask here when it does."
3. **Crew:** a card per crew member with the face, title, role, project and model, a "says" bubble (its latest status line, in its own words), what it is doing now, a thin progress line, its status and its PR link. Clicking a card opens a side panel with the brief, what it reported, changed files, and buttons to open its terminal or message it.
4. **Activity:** what happened, newest first, with a "New since you last looked" line.

## Rules

- Answers and messages go to the lead as a wake; the page never writes mate's records.
- The page costs no tokens: it reads mate's files. "Says" reuses the status lines crew members already write.
- No `innerHTML`: build from `<template>` clones and DOM calls.
- WCAG 2.1 AA: real buttons, labelled fields, visible focus, status in words as well as faces.
