# Pi Rex

Pi Rex is the shared boundary for Pi packages that use the Rex CLI, and the one place that decides between Herdr mode and Rex mode. Rex owns command meanings; consumers own workflows and response validation.

## Language

**Multiplexer mode**:
Herdr mode or Rex mode, chosen once from pane variables and the shared `multiplexer` setting. In `auto`, the innermost multiplexer wins.

**Rex block**:
The terminal location in which a program runs; the Herdr pane counterpart. `REX_BLOCK` names the caller's block.

**Rex window**:
A tab in a Rex session; the Herdr tab counterpart.

**Rex session**:
A named group of windows; the Herdr workspace counterpart.

**Session scope**:
Rex resolves a target ID only inside the caller's session unless `-s SESSION` names another, so every helper passes the session.

**Launch**:
A block created with its command. Rex starts the command directly, so no shell-readiness probe is needed.
