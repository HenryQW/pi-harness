# Pi Herdr Tools

Pi Herdr Tools connects human-directed Pi conversations to Herdr tabs, panes, and worktrees, and to Rex windows and blocks in Rex mode. Conversation clones, side questions, and worktree handoffs are distinct from checked subagent delegation.

## Language

### Managed commands

**Managed command**:
An already authorized, bounded, noninteractive local shell command in a dedicated Herdr terminal, separate from named Pi agents.

**Command runner**:
The packaged standalone Node process that owns one command's ordinary child process group, bounded output, private cancellation control, and atomic completion.

**Command claim**:
The private one-time record that binds an immutable job specification to one runner and exact Herdr terminal identities. It prevents another execution after uncertain dispatch or a crash.

**Unknown command ownership**:
An unproved launch or termination outcome. Writer admission and worktree-removal protection remain held; saved process numbers and screen text cannot release them.

**Command completion delivery**:
A notice saved for the original launching session until it is idle and its current branch contains the launch entry. Delivery starts a model turn. Command state stays outside transcripts, independent of conversation rewind.

### Clones and handoffs

**Active-path clone**:
A separate Pi session containing the original conversation's root-to-current-leaf path, without sibling branches. The original session remains active.
_Avoid_: full session copy, session fork

**Clone tab**:
A new tab in the current Herdr workspace containing an active-path clone with the same working directory.
_Avoid_: worker tab, worktree tab

**Worktree clone**:
An active-path clone in a fresh Herdr Git worktree workspace, with the new checkout as its working directory.
_Avoid_: branch clone, repo copy

**Worktree handoff**:
A new task sent as one self-contained prompt to a new Pi agent in a fresh Herdr worktree based on local `main`. It does not copy the current conversation or provide checked integration.
_Avoid_: worktree clone, delegation

**Ambiguous launch**:
A launch whose response cannot prove whether Herdr created or started the target. Known resources remain for inspection.
_Avoid_: failed clone, cleanup failure

**Worktree completion**:
The explicit end of a task that removes its linked checkout and closes its Herdr workspace tabs. Forced completion permits loss of uncommitted work and removal while other workspaces still use the checkout. It never bypasses managed-command ownership or active checkout admission.
_Avoid_: Pi exit, implicit forced cleanup

### Bouncer

**Bouncer**:
A Pi session selected by `PI_BOUNCER=1` that polls an executable tick and asks for approval of pushes, pull request creation, and merges in `bash`.

**Bartender**:
A Pi session selected by a `bouncer/<issue>` or `bouncer/<issue>-<slug>` branch. Its tool gate blocks handoffs, pushes, and the GitHub command line.

**Tick digest**:
The script-provided string used to decide whether the latest items or failures can wake the Bouncer.

### Side questions

**Main**:
The parent Pi session that owns side-thread launch and merge delivery.
_Avoid_: parent agent

**Side thread**:
A separate Pi conversation for a bounded question, with a fixed snapshot of Main's context and the same working directory. Conversation separation is not file isolation.
_Avoid_: child agent

**Side pane**:
The Herdr pane that hosts a side thread.
_Avoid_: child pane, BTW tab

**Side-thread transcript**:
The user and assistant text returned to Main from a side thread, without tool payloads.
_Avoid_: full child context

**Merge request**:
A one-way handoff of a side-thread transcript and follow-up prompt to Main. It is not a Git merge or an acknowledgement from Main.
_Avoid_: merge acknowledgement

**Pending delivery**:
A merge request saved for its original Main session but not yet consumed there.

### Titles and attention

**Display title**:
A model-generated English task phrase, in sentence case, shared by the Pi conversation and its Herdr location. It has at most four words and 20 characters.
_Avoid_: semantic title, raw generated branch

**Semantic branch**:
A Git-safe branch name made from a task kind and display-title words, for a detached or Herdr-generated worktree branch.
_Avoid_: display title, arbitrary Git mutation

**Generated worktree label**:
Herdr's default linked-worktree name, eligible for automatic replacement by the display title.
_Avoid_: semantic branch, custom workspace name

**Custom workspace name**:
A workspace name chosen by the user, replaced only by an explicit rename.
_Avoid_: generated worktree label

**Sole-pane tab**:
A tab containing only the current pane, so its label can represent the current conversation without misrepresenting another pane.
_Avoid_: single-pane session, empty tab

**Idle recap**:
A model-generated summary of at most 40 words with the goal, current state, and next action, shown to the user after a settled run stays idle. It never enters model context.
_Avoid_: session summary, compaction summary

**Dialog blocked status**:
The Herdr indication that Pi waits for a user answer in an interactive dialog. It carries no dialog title or content.

**Rex mode**:
The mode chosen by `@henryqw/pi-rex` in a Rex pane. Side threads, tab clones, and titles use Rex blocks and windows; features that need Herdr worktree workspaces or socket identity stay Herdr only.
