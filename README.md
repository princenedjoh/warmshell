# warmshell

A remote terminal that feels local over slow connections.

- **Instant typing.** Letters appear at once, before the server answers.
- **Instant scrolling.** History lives in your own terminal app, so the mouse wheel and search are local.
- **Sessions stay warm.** Close the window, sleep the laptop, change networks: your session is still there.

| 500 ms round trip | Key press to screen | Scrolling | Survives sleep and network changes |
|---|---|---|---|
| ssh | ~510 ms (measured) | local | no |
| mosh | instant | no history | yes |
| tmux -CC | a round trip | local | no |
| **warmshell** | ~1-2 ms (measured) | local | yes |

## Install
Needs Node 20 or newer on both sides. No root needed on the server.

Until the first npm release, install from a copy of this repo on your own computer:

```sh
git clone https://github.com/princenedjoh/warmshell.git && cd warmshell
npm install && npm install -g .
```

You do not install anything on the server yourself: the first connection puts the server part in `~/.warmshell`.

## Use
```sh
warmshell user@server            # open the session "main" (made if needed)
warmshell user@server work       # a second session, for another window
warmshell ls                     # list sessions on the last server used
warmshell attach work            # go back to one
warmshell kill work              # end one
```

It uses your normal SSH login, including names from `~/.ssh/config`. To leave a session running, close the window or press
`Ctrl-^` then `.`

## Good to know
- **Firewall:** it works over SSH alone. For the best recovery from packet loss and network changes, allow UDP ports
  60000-61000 to the server (on EC2: an inbound rule in the security group).
- **Claude Code** is started in its normal printing mode so scrolling is local. To get its full-screen view, start it with
  `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=0`.
- **tmux, vim, less** work, but scrolling inside them still waits for the server. You do not need tmux to keep sessions.
- A session can be open in one window at a time. Opening it again moves it.
- Right after Enter, and in places it does not recognise, the first letters wait for the server. This keeps passwords hidden.
- If the connection drops, the window title shows `[offline 12s]`. What you type is kept and sent later.

How it works: [DESIGN.md](DESIGN.md). Testing on a slow network: `test/lab.sh` and `test/bench.mjs`.
