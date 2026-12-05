# Program Status (OSC 7501): accept a late reply to the support query, so status works inside tmux

> Draft feature request for Claude Code (anthropics/claude-code). Not filed yet.

## Summary

Claude Code reports its state with OSC 7501 (`state=idle|working|done`) only when the terminal answers `OSC 7501 ; ?`. The query goes out together with `CSI c` (device attributes), and if the `CSI c` answer comes first, Claude Code settles on "no support" for the rest of the session. Inside tmux the `CSI c` answer always comes first, because tmux answers it itself while it is still reading Claude Code's output. A tool outside tmux has to see the query before it can reply, so even a reply sent within milliseconds arrives too late.

Claude Code already seems to handle the reply at any time for attached sessions: the 2.1.334 binary contains `attach: OSC 7501 reply` next to `probe: no reply to OSC 7501 ; ?`. **Please do the same in the normal interactive session:** if a reply arrives after the probe settled on "no", turn program status on.

## Environment

- Claude Code 2.1.334, macOS
- tmux 3.8. The tool watching the pane reads its raw output with `tmux pipe-pane` and replies with `tmux send-keys -H`.

## Steps to reproduce

1. Start Claude Code in a tmux pane with `CLAUDE_CODE_DISABLE_TERMINAL_TITLE` unset.
2. Pipe the pane's raw output to a file with `tmux pipe-pane -t <pane> 'cat >> raw.log'`.
3. When `ESC ] 7501 ; ?` shows up in `raw.log`, send the reply into the pane:
   `ESC ] 7501 ; ? : states=idle,working,done,blocked,error : kinds=permission,question,auth ESC \`
4. Send a prompt and let the turn finish.

**Observed:** `raw.log` contains only `ESC ] 7501 ; ?` and never a status report. The late reply is quietly dropped: the input line stays as it was, with no stray characters.

**Control:** I ran the same binary under a bare PTY that sends the reply before answering `CSI c`. With one prompt it reported:

```
ESC]7501;state=idle:app=claude-code
ESC]7501;state=working:app=claude-code
ESC]7501;state=done:app=claude-code
```

The protocol works; only the timing decides.

**Expected:** a reply that arrives after the `CSI c` answer still turns status on.

**Workarounds checked:** I found no environment variable or setting in 2.1.334 that turns program status on.

## Other ways to fix it

- When `TMUX` is set, don't treat the `CSI c` answer as final for program status, since tmux gives it on the outer terminal's behalf.
- Add an environment variable that forces program status on, as `CLAUDE_CODE_FORCE_TERMINAL_IMAGES` does for images.

## Why it matters

Tools that run many agent sessions in tmux, such as terminal multiplexers and orchestration dashboards, currently guess whether Claude Code is working or waiting by reading the screen. OSC 7501 would give them an exact answer, but inside tmux it can't be turned on today.

## Related

`CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` also turns program status off. The Claude desktop app sets this variable in the shells it starts, and a tmux server started from one of those shells passes it to every pane. Program status is then silently off there, though the variable's name only mentions the title.

---

How Claude Code decides was read from strings in the 2.1.334 binary, not from its source or a debug log.
