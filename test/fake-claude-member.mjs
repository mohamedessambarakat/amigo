// A stand-in for Claude Code as a crew member: it takes the flags a real crew member's launch passes (--name, --session-id or --resume,
// --settings, --permission-mode), reads the prompt the way fake-agent.mjs does, and behaves like it (MODE: words in the brief).
const flagsWithValue = new Set(['--name', '--session-id', '--resume', '--settings', '--permission-mode', '--model', '--effort']);
const rest = process.argv.slice(2);
const words = [];
for (let i = 0; i < rest.length; i++) {
  if (flagsWithValue.has(rest[i])) i++;
  else words.push(rest[i]);
}
process.argv = [process.argv[0], process.argv[1], ...words];
await import('./fake-agent.mjs');
