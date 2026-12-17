---
name: updatemate
description: When the user types /updatemate or asks to update mate - fast-forward mate's own code folder and pick up the new instructions.
---

# updatemate

Run `mate update`. It fast-forwards mate's live code folder from origin (never forced; a dirty or diverged folder is skipped and reported) and prints:

- `reread-contract: yes` - read `prompts/mate.md` in mate's code folder now and follow it from here on.
- `reinstall-skills: yes` - run `mate install-skill` so the mate commands match the new code.
- `restart-session: yes` - the hooks or the launch changed: tell the user a fresh mate session picks it up; this one keeps the old wiring until then.

Reply in one line: on the latest, or what was skipped and why.
