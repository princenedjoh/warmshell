# warmshell: brief for the agents building it

A terminal for working on a far-away server over a slow connection that **feels local**, published on npm as
`warmshell` (github.com/princenedjoh/warmshell, private until the first release).

## The problem
The owner runs Claude Code agents on an EC2 box (us-east-1) from a Mac whose round trip to AWS is 0.4–0.6 s.
- Plain SSH: every keystroke and every scroll waits for the round trip.
- mosh: typing is instant (it predicts the echo locally) and it survives sleep and network changes, but it has no
  scrollback, so scrolling goes through tmux on the server and waits for the round trip again.
- iTerm2's tmux integration (`tmux -CC`): scrolling is local and instant, but typing lags (plain SSH) and it only works in iTerm2.
No tool today gives all three. warmshell should.

## Must have (v1)
1. **Instant typing:** local echo prediction like mosh, including backspace and cursor moves; wrong guesses are corrected quietly.
2. **Instant scrolling:** scrollback lives on the user's machine, in their own terminal (cmux, iTerm2, Terminal.app, Ghostty...),
   so mouse-wheel and search are local.
3. **Sessions that stay warm:** named sessions keep running on the server when the window closes, the laptop sleeps or the
   network/IP changes; reconnecting returns to the same screen with history intact.
4. **Works with full-screen and inline TUIs**, above all Claude Code itself.
5. **Easy install:** `npm i -g warmshell` on both sides (or the client installs the server part over SSH on first connect),
   no root needed on the server. Uses the user's existing SSH login.

## Nice to have
- `warmshell ls` lists sessions; `warmshell attach <name>`; one window per session.
- Works through firewalls that only allow SSH (fall back from UDP to TCP).

## How to work
- Start with research and a short design doc (DESIGN.md): transport (UDP like mosh vs SSH), how output is captured on the server
  (tmux control mode, own PTY server, ...), how local scrollback and prediction fit together, language/packaging (pure Node vs a
  small native binary shipped through npm). Compare with mosh, Eternal Terminal, tmux -CC, zellij. Then a prototype.
- Test over a deliberately slow link: `tc qdisc add dev lo root netem delay 250ms` (500 ms round trip) on the box, and with
  packet loss. Measure keystroke-to-screen time; the target is under 20 ms for predicted typing and scrolling.
- The owner tries each milestone from the Mac. Keep a short CHANGELOG.
- Release: MIT licence. Publishing to npm runs from GitHub Actions on a version tag (npm Trusted Publishing, no token on the
  box), like the owner's other CLIs. Nothing goes public or to npm without the owner's OK.
- Owner preferences: short, plain-language updates; no AI attribution in commits.
