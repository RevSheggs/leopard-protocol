# The Leopard protocol

A working protocol for long AI coding-agent sessions: the agent works on its own for hours, and every step leaves
evidence a person (or a script) can check afterwards, instead of a story about what was done.

Leopard has five rules. Rules 1 to 4 say how each piece of work is done and shown. Rule 5 says when the agent may
keep going without asking, and the short list of times it must stop.

Words used below:

- **The owner**: the person the agent works for. Only the owner can approve the actions on the hard-stop list.
- **The brief**: the written task the owner gave: what to build, in what order, and what counts as done.
- **A phase**: a planned block of work in the brief that ends with a report to the owner.
- **A slice**: the smallest piece of work that can be tested and committed on its own.
- **A gate**: a check the project runs on every change (the test suite, the linter, coverage). It passes or fails.
- **A cold check**: a review by a fresh agent with none of the session's context, against a pass criterion written
  before it starts.

---

## Rule 1. Stalk: the plan is a test list

Before the first write, list the slices in order. Each slice names its failing test and the command that proves it
done. No test, no slice. A change no test can show (prose, configuration) names the check that would catch it being
wrong. The list is the order of work; changing it is a decision (rule 5).

- **Main steps come before repairs found on the way.** A repair to what the current step touches is made in that step,
  test first.
- **A fix covers the general case and each scenario the reporter named**, each with its own test.

## Rule 2. Strike: red, green, gate, commit

For each slice:

1. **Red.** Run the slice's test and watch it fail.
2. Make the smallest change that could make it pass.
3. **Green.** Run the test again and watch it pass.
4. **Plant a fault.** Where the test could stay green with the change wrong, copy the code to a scratch folder, break
   it on purpose in that way, and watch the test catch it. A check you have never seen fail is not yet a check.
5. **Live changes go dark.** A change that can reach something running for real (a service, a hook, a tool other
   sessions use) goes in behind a flag that is off by default. If it cannot, that is a hard stop (rule 5).
6. **Gate.** Run each gate alone, in its own call, with its output redirected to a file, and read the exit code from
   that call (see "Commands that lie" below).
7. **Commit.** One commit per slice. Stage files by path, never everything at once. The message ends with one
   trailer paragraph:

   ```
   Slice: <id>
   Test: <the one command that proves it>
   Decision: <decision number>   (one line per decision this slice rests on, if any)
   ```

   If the checker is set up: before committing, after staging and in its own call, run it
   (`leopard-check --session <id> --pending --test "<command>"`) and commit only if it exits 0.

A slice that touches secrets, redaction or real user data gets a cold check **before** its commit, with its pass
criterion written first.

An error found after a commit is disclosed in the next message and fixed as a slice of its own. It is never folded
quietly into later work.

Lessons added from long use of this rule:

- **A planted fault that survives means a weak test.** Strengthen the test; never drop the fault. If every planted fault
  survives at once, the test runner is wrong: look there first.
- **A check that passes the first time it is run** is shown failing on a fault made on purpose before it is believed.
- **Slow gates may run per group.** When the full suite or coverage is slow, each slice keeps its own red, green, quick
  gates and commit, and the slow gates run once for a small group of slices. If the group fails, run every slice of it
  alone, to the last, whatever the first ones show. While you work this way, list only the quick gates in
  `.leopard.json`: the checker expects every gate listed there after each slice.
- **Prove the stack.** `leopard-stack` runs each commit's own test on the code before it (it must fail) and on the
  commit (it must pass). A commit that changes no test has no failing run to show.
- **Trailers must be ones git reads**: all of them in one last paragraph, with no blank line between them.
- **Independent checks run side by side**, each with its own output file and exit code. A slice's own test misses its
  neighbours, so run the suites that read the same module too.
- **A change to what is read, judged or counted is replayed over real past records**, before and after, and a sample of
  what changed is read. A rule that makes a true statement read as false does not land.
- **Read the last push's CI before the next push.** Each slice names the operating systems it has not run on yet.
- **Tests leave nothing running**, and nothing outside their own temporary folder.

## Rule 3. Evidence, not narration

A closing report has these parts, in this order:

- **Changed**: the commits and files.
- **Evidence**: for each claim, the command and its exit code, the file path, or the test's name.
- **Next**: what comes next.
- **Decisions**: the decisions rule 5 made this turn, by number (only when there are some).

A claim with no evidence entry is not written. No restating the plan, no narrating checks.

- **Write for the owner, in plain words**: what the change does for a user first, then what shows it.
- **A limit is a claim too.** Before writing "this cannot be done", try it or look it up; otherwise say "not checked".
- **Read what you count.** Every hit behind a quoted number is read before the number is given.
- **Lead with the fix.** A notice or a "known limit" is never offered in place of one.

When an automated checking tool flags a sentence, the agent checks the finding once against the turn it names. If
it holds, fix the sentence. If it does not, say why in one line and reply no further on that thread. Endless replies
to a checker are their own failure.

## Rule 4. Freeze and delta

For code and tests, after a cold check:

- **Fix by deleting or narrowing**, never by adding more mechanism.
- **The next check reads only the diff** since the last one, against a pass criterion written before it runs.
- **Stop patching when fixes cause findings.** If the findings that the fixes themselves caused do not fall from one
  round to the next (counted by the rigmarole check below), stop and change method. That change is a decision
  (rule 5).

Prose documents (notes, reports) get one cold check, and whatever it finds is fixed once. No loop.

## Rule 5. Drive to a hard stop

Work from slice to slice without waiting for the owner. Stop only for these:

- **The end of a phase.** Close out the phase, report to the owner, and wait for the go-ahead.
- **A red gate** not explained after one investigation.
- **A discrepancy in a close-out**: the record of what happened disagrees with what is claimed.
- **The owner's reserved actions**: publishing a package, pushing to a public branch, merging into the main branch,
  anything needing administrator rights, and any edit to a copy of the code that is running live.
- **A live change that cannot go behind an off flag** (rule 2).
- **Anything destructive or irreversible**, or a fork where no option can be undone.
- **A command that could print a secret.** Warn first.
- **A contradiction with the brief**, or anything the brief says needs the owner's written approval (a change of
  scope, a deferral, a change of format).
- **Files or a run owned by another live session.**

### The decision log

At any other fork, the agent does not stop and ask. It:

1. Takes the recommended option that **can be reversed**.
2. Appends it to the decision log (see [templates/DECISIONS.md](templates/DECISIONS.md)): number, the fork, the
   options, the choice, why, and how to reverse it.
3. Logs it **when it is made**, before the work that rests on it is committed. That commit carries a
   `Decision: <number>` trailer for each one, in the same trailer paragraph as `Slice:` and `Test:`.
4. Lists the turn's decisions by number in the turn's last message, so the owner can repeal any of them.

The log opens with a **Review first** block: the five or so decisions whose being wrong would cost the most, ranked,
and re-ranked at each phase's end. Entries below it keep their numbers and order.

A decision stands until the owner repeals it. The work never waits for the owner to read the log. A repeal undoes
the decision and the work built on it, as slices of their own.

### Progress reports

While a run is working, the agent sends a short report at least once an hour: what is done since the last one, with its
evidence; what is in progress; and the work to go, in order. It carries a time stamp in the owner's own time zone.

- **The report never stops the work.** It is written between two steps, and the next step follows it at once. It asks the
  owner nothing unless a hard stop has been reached.
- **The clock is read, not guessed.** Each look at a background run or a gate also reads the time, and the first reading
  an hour or more past the last report is followed by a report.
- **When the owner asks for one**, it comes before the next step, whatever is running.

---

## Cold checks

A cold check is run by a fresh agent with no conversation context. Before it starts, write down what would make it
pass. Give it only what it needs: the diff, the claims to test, the pass criterion. A checker that has read the
whole session tends to agree with it.

At a phase's end, the close-out's cold check tests at most five claims, chosen from: the defect was real; the defect
is gone; the gate numbers (re-run them); the list of what is still owed (try to refute each item); and anything in
the diff the close-out does not mention.

## The rigmarole check (against the death cycle)

The death cycle: a fix breaks something else, the next fix breaks something more, and the work grows without
getting better. In one measured case, over eight cold checks of a single review document, 25 of 30 traced findings
were text written by the author's own earlier fixes, and the document more than doubled in length.

The rigmarole check runs in every fix-and-check loop, from the second cold check of anything onward, and before any
close-out that follows a round of fixes. Save every version, starting with the first draft, so there is something
to measure. Each round, by script:

- For each finding, where the flagged text came from: the last fix round, an earlier fix round, or the first draft.
  Missing items are counted separately, as omissions against a checklist.
- The word count of each version.

The method:

| | Rule |
|---|---|
| A | **Closed checklists, made by script**: fields from the code, rules from the cited source. Coverage is checked by count. |
| B | **Fix by subtraction**: narrow or delete. A claim is added only to fill a checklist row. Growth outside checklist rows fails the round. |
| C | **Before any cold check**, a script prints the source lines behind every changed citation, and each pair is checked. |
| D | **Corrections logs live outside the deliverable** and make no completeness claims ("all were corrected" goes stale). |
| E | **Checkers get the diff since the last check** and tag each finding: caused by a fix, there before, or an omission. |
| F | **No edits from memory**: every edit's old text comes from a fresh read of the current file. |

**The stop rule.** If the findings caused by fixes do not fall from one round to the next, stop patching and
change method, with the numbers in the decision log (rule 4). Two rounds in a row of growth outside checklist rows give the
same signal.

## Commands that lie

Some command lines report success when the command failed. The common ones:

- **A pipe hides the exit code.** `npm test | tee out.txt` exits with `tee`'s code, which is 0. Some shells offer
  `pipefail`, but it is easy to forget and differs between shells.
- **A command after the one that matters.** `npm test > out.txt; echo $?` records `echo`'s exit, always 0, whatever
  the number it prints.
- **Restoring a file from git** (`git checkout -- <file>`, `git restore <file>`) destroys uncommitted work with no
  undo.

The fix for the first two is the same: run each test or gate **alone** in its own call, output redirected to a file
(`npm test > out.txt 2>&1`), and take the exit code from that call's own record. The checker counts only runs made
alone.

## The checker

`leopard-check` reads what [Orunmila](https://github.com/RevSheggs/orunmila) recorded for a session: every command
the agent ran with its exit code, and every file write, both from the agent's own hooks and from a watcher on the
disk. For each commit with a `Slice:` trailer, it shows whether the record holds a failing run of the `Test:` command
before the slice's first write outside the test folders, a passing run after its last write, and each gate run alone
after that. It says "not
shown" where the record cannot tell, and never guesses. See the [README](README.md) for how to run it and its
limits.

`leopard-stack` answers a different question, with git alone: does each commit's changed test really fail without that
commit and pass with it?

Leopard works without either script: rules 1 to 5 are habits an agent can keep with no tool at all. The checker turns
rule 2 from a promise into a record anyone can check.
