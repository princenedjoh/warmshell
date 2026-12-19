# warmshell design

## The idea in one paragraph
The server keeps the real session: a small background program per session owns the shell and a copy of its screen.
The laptop receives the **raw output** of the shell and writes it straight into the user's own terminal, so lines that
scroll off the top land in that terminal's normal scrollback: wheel and search are local. The client also keeps a
hidden copy of the screen, so it can draw your keystrokes before the server answers and put things right if it guessed wrong.

## What exists today
| | Typing | Scrolling | Survives sleep / IP change | Works in any terminal |
|---|---|---|---|---|
| ssh + tmux | waits | waits | tmux yes, ssh no | yes |
| mosh | instant | none (only the visible screen is sent) | yes | yes |
| Eternal Terminal | waits | local (raw output) | yes (TCP reconnect) | yes |
| tmux -CC | waits | local | no | iTerm2 only |
| zellij | waits | waits | session yes, link no | yes |
| **warmshell** | instant (like mosh) | local (like ET) | yes | yes |

mosh cannot add scrollback easily because it sends "the screen now", not "what was printed". ET sends what was printed
but predicts nothing and replays everything after a gap. We send raw output while the link keeps up, and switch to
"missing lines + the screen now" when it does not.

## Decisions
**Language: plain Node, no build step.** Easy to ship through npm and to copy to the server. The only native part is the
pseudo-terminal on the server (`@lydell/node-pty`, prebuilt, no compiler needed). Screen copy: `@xterm/headless`.
Cost: roughly 60-90 MB of memory per session on the server. One process per session, so one crash cannot take down
the others, and old sessions keep running after an upgrade.

**Transport: start on SSH, move to UDP.** One `ssh` call logs in, installs the server part if needed, and starts or finds
the session. That SSH pipe is usable at once. Meanwhile the client tests UDP (ports 60000-61000, AES-256-GCM, key sent
over SSH). If UDP answers we move to it; if it is blocked we stay on SSH. Both carry the same packets and the same
numbered streams, so moving between them loses nothing. If everything goes quiet, the client starts a new SSH by itself.

**Reliable stream over UDP.** Numbered bytes, selective acks, resend. Small packets (keys, echoes) also carry the
previous unacknowledged small ones, so one lost packet usually costs nothing. Speed control reacts to growing delay and
heavy loss, not to a few random losses, because long bad links lose packets at random.

**Falling behind.** If more than ~128 KB is waiting, or the client is away, the server stops queueing raw output and
remembers the line where it stopped. When the link is ready it sends the missing lines from its own history (10,000) and
then the current screen. So `cat hugefile` cannot block Ctrl-C for long, and waking a laptop does not replay hours of spinner.

**Terminal questions.** Programs ask the terminal things ("what colour is your background?"). While streaming, the real
terminal answers. While the client is away or behind, the server's screen copy answers, so nothing hangs, and stale
questions are never replayed into your prompt.

**Claude Code.** By default it may use the full-screen view, where it does its own scrolling on the server: slow by nature.
Sessions set `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1`, which makes it print normally, so scrolling is local.
Other full-screen programs (vim, less, tmux) work, but scrolling inside them still needs the round trip.

## Prediction
- Every key has a position in the input stream. The server reports `written` (given to the shell before this output) and
  `settled` (given to the shell at least 40 ms ago).
- A predicted character is a (column, character) on the cursor's row. When the real screen shows it, it has landed and we
  stop drawing it. If it has not landed well after `settled`, the guess was wrong: erase all guesses, go back to hidden mode.
- **Hidden mode:** guesses are tracked but not drawn until one is proved right. This keeps passwords off the screen.
  We skip hidden mode only where the text before the cursor is a prompt (`$ `, `% `, `❯ ` ...).
- Letters, backspace and left/right are predicted. Enter, Tab, Ctrl keys, paste and so on are not: we wait for the answer,
  then carry on.
- Drawing uses only left/right moves from the real cursor, so a difference between our screen copy and the real terminal
  cannot damage other rows. We only draw between complete escape sequences and never inside a synchronized update.

## Security
Login is the user's own SSH. Each connection has a random 256-bit key that travels only inside SSH (stdin, never the
command line). UDP packets that fail authentication are dropped silently. Sockets live in `~/.warmshell` (mode 0700).

## Known limits
- The first letter in an unknown place (no recognised prompt) shows after one round trip.
- Right after Enter, new typing shows once the server has answered.
- At the right edge, where text wraps to the next line, a letter can wait for one round trip.
- One window per session: opening it elsewhere moves it there.
- Sessions do not survive a server reboot. SSH agent forwarding is not kept.
