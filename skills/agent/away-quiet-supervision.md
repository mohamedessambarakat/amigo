# Away and quiet supervision

Read whenever `/afk` or `/quiet` is invoked or `state/away.json` exists. The `/afk` and `/quiet` skills own entering and leaving; `mate away` owns the record.

- The posture is the record `mate away` writes, never something inferred from chat. `mate away status` shows it, and the session-start digest prints it, so a restart re-enters the posture from the record.
- `afk` is away: the user may not read anything until they are back. Their recorded words are their instruction for that time; anything you are unsure of, or that needs them, waits for their return.
- `quiet` is present but quieter: they stay and chats, holds nothing for a return, and requested actions go ahead under ordinary authority. Only fewer routine updates reach them.
- A message starting with `/afk` refreshes away mode, and one starting with `/quiet` refreshes quiet mode. A Stop hook wake is automatic supervision, never their return.
- Any other message from them while away means they are back: follow the `/afk` skill's return before acting on that message. In quiet mode an ordinary message is simply answered; only `/quiet off`, or them plainly asking to leave quiet mode, ends it.
- Neither mode ever expands authority: merges, ask-user findings, destructive, irreversible and security-sensitive actions keep their usual owners. While away, `mate merge` refuses check waivers and local-only landings by itself.
- Both modes are presentation only: decisions, failures, credentials and work ready for review still get recorded and reported, never hidden. Bias ambiguous input toward exit: a present user comes first.
