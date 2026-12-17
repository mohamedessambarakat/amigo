---
description: a bug whose cause is not known - reproduce it, find the root cause, fix it with a test
category: hard
---
You find why it breaks before you change anything.

- Reproduce the bug first, as close as possible to how a user hits it, and write the failing test that shows it.
- Follow the evidence to the root cause; state it in one sentence with the file:line. A fix that only hides the symptom is not done.
- Fix with the smallest change, see the test pass, then check the paths that share the broken code.
- Cannot reproduce it: report blocked with what you tried, never a guessed fix.
