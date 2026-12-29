# Leopard

A working protocol for long AI coding-agent sessions, and two small scripts that check it was followed.

Long agent sessions drift in two ways: the agent stops to ask about things it could have decided, or it keeps going
and reports work it cannot show. Leopard handles both. The agent drives on its own from slice to slice, logs each
decision so the owner can undo it later, and stops only at a short list of hard stops. Each slice leaves a record: a
failing test, then a passing one, then the project's gates, then one commit.

- **[PROTOCOL.md](PROTOCOL.md)** has the five rules, the hard-stop list, the decision log, cold checks, the
  rigmarole check (against fixes that cause the next round's findings), and "commands that lie".
- **[leopard-check.js](leopard-check.js)** checks rule 2 against the session's record, not against the agent's own
  account of it.
- **[leopard-stack.js](leopard-stack.js)** re-runs a stack of commits: each one's new test must fail without it and pass with it.
- **[templates/](templates/)** has a decision log to start from and an example `.leopard.json`.

Free and open source under the Apache 2.0 licence.

## Quick start

1. **Give your agent the protocol.** Copy [PROTOCOL.md](PROTOCOL.md) into the instructions file your agent reads at
   the start of a session (`AGENTS.md`, `CLAUDE.md`, or your agent's equivalent), or link it from there. Edit the
   hard-stop list to match what you reserve for yourself.
2. **Start the decision log.** Copy [templates/DECISIONS.md](templates/DECISIONS.md) into your repository and tell the
   agent where it is.
3. **Optional: turn on the checker.** It needs [Orunmila](https://github.com/RevSheggs/orunmila) installed in the
   project, so there is a record to read. Follow Orunmila's README, then start a new agent session (hooks load when a
   session starts).

That is all the protocol needs. Leopard works without the checker; the checker turns "I ran the tests" into
something you can check.

## The checker

`leopard-check` reads Orunmila's event log for one session: every command the agent ran with its recorded exit code,
and every file write. For each commit whose message has a `Slice:` trailer, it reports:

- **red**: a failing run of the commit's `Test:` command, run alone, before the slice's first write outside the test
  folders ("n/a" when the slice only touched tests);
- **green**: a passing run of it, alone, after the slice's last write;
- **gates**: each configured gate, run alone after the last write, its latest run passing.

A slice is "shown" only when all three hold. Where the record cannot tell, it says "not shown", and never guesses.
Every report ends with a list of what the check could not see.

"Alone" means the recorded exit code is the command's own: one command, with only redirections and a leading `cd`
into the repository. A pipe, `;`, `&&` to another command, a subshell or a heredoc means the recorded code may be
another command's, so that run does not count (see "Commands that lie" in [PROTOCOL.md](PROTOCOL.md)).

### Run it

Node 18 or later. No dependencies.

```
node leopard-check.js --session <session-id>
```

It reads `~/.orunmila/events.jsonl` (or `$ORUNMILA_HOME/events.jsonl`) and the git repository in the current folder.

| Option | What it does |
|---|---|
| `--session <id>` | The agent session to check (required). |
| `--repo <dir>` | The repository, if not the current folder. |
| `--log <file>` | Another event log. |
| `--gate` | Exit 1 unless every slice this session committed is shown. Also exits 1 when there is none (a gate over nothing is not a pass), or when a Slice commit in the session's time span has no recorded maker. |
| `--pending --test "<command>"` | Check the staged slice **before** committing it. Exit 0 only when it is shown. |
| `--gate-command "<command>"` | Add a gate (repeatable), on top of `.leopard.json`. |
| `--include-sub-agents` | Count the session's sub-agents' runs and writes as its own. |
| `--no-transcripts` | Do not read Claude Code's sub-agent transcripts. |
| `--claude-dir <dir>` | Where Claude Code keeps its files, if not `~/.claude`. |
| `--json` | Print the full result as JSON. |

Exit codes: 0 as a reporter; 1 with `--gate` or `--pending` when something is not shown; 2 on a usage error or a
session with no records.

### Configure the gates

Put a `.leopard.json` in the repository's root (example in [templates/leopard.json](templates/leopard.json)):

```json
{
  "gates": ["npm test", "npm run lint"],
  "testPaths": ["test/", "tests/", "__tests__/"]
}
```

`gates` are the commands every slice must pass after its last write. Each must be one command. `npm test` also
matches a run of `npm run test`. `testPaths` are the folders whose files are tests: a slice that writes only there
needs no red run. With no gates configured, only red and green are judged, and the report says so.

### Before each commit

Make it part of rule 2: after staging, in its own call,

```
node leopard-check.js --session <id> --pending --test "npm test"
```

and commit only on exit 0. The commit message then ends with:

```
Slice: <id>
Test: npm test
```

### Who made a commit

The checker judges only this session's own Slice commits. A commit belongs to the session whose recorded
`git commit` ran first at or after the commit's time, within ten minutes. Slice commits from other sessions in the
same time span are listed, never judged on this session's runs.

### Limits

- **The exit code is the one Orunmila's hook recorded.** On some agents a failure is recorded as 1 whatever the real
  code was.
- **A command run in the background** is recorded when it is launched, so it can read as passed.
- **A run's working folder** is known only from a leading `cd`.
- **A file written by a command** (a redirect, `sed`, a script) has a record only if Orunmila's disk watcher was
  watching that folder.
- **Sub-agent transcripts** are read for Claude Code only. A run taken from a transcript has no exit code, only
  whether the tool reported an error.
- It checks that tests ran and passed, not that they test the right thing.

## Prove a stack of commits

`leopard-stack` needs no Orunmila log, only git and your own commands. For each commit after `--base`, in a separate
checkout, it runs the commit's `Test:` command on the code before it, with only its test files put in place (it must
fail), then on the commit itself (it must pass), then each gate. A commit that changes no test file, or only test files,
has no failing run to show and is judged on the other two; the output says so.

```
node leopard-stack.js --base <rev> --tree <a new folder outside the repository>
```

| Option | What it does |
|---|---|
| `--base <rev>` | Where the stack starts; this commit is not included (required). |
| `--tree <dir>` | The separate checkout, made as a git worktree when it does not exist (required). |
| `--tip <rev>` | Where the stack ends, if not `HEAD`. |
| `--gate "<command>"` | Use this gate in place of the ones in `.leopard.json` (repeatable). |
| `--each "<command>"` | Add a gate (repeatable). |
| `--json` | Print the full result as JSON. |

It exits 0 only when every commit is shown, 1 when one is not, and 2 on a usage or git error. Commands run without a
shell, so wildcards and variables are not expanded. **It runs the commands written in
the commits, so use it only on commits you trust.** It does not say whether the test was seen to fail before the code was
written; that is `leopard-check`'s job. The worktree stays afterwards, with a link to your `node_modules` if you have one:
`git worktree remove --force <dir>` takes it away.

## Tested on

The scripts' tests build throwaway git repositories and made-up event logs in the system's temporary folder. CI runs them on Linux, macOS and Windows, on Node 18 and 22.

## Licence

Apache 2.0. See [LICENSE](LICENSE).
