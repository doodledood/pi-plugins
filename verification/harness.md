---
ask-first: ask
---
- Everything runs locally from the repository root after `npm install`; there is no service to
  start, so no control commands are declared.
- Package tests that run Pi's real `find` and `grep` tools need `fd` and `rg`. Pi looks for them
  in `~/.pi/agent/bin` and on `PATH` (`fd` or Debian's `fdfind`), and otherwise download them
  through GitHub's unauthenticated release API on first use, which shared egress IPs (cloud
  sessions, CI runners) often exhaust with a 403 rate-limit error. Install them first there, for
  example `apt-get install -y fd-find ripgrep`; without `fd` the slack-companion search test
  fails with `fd is not available and could not be downloaded`.
- Package tests that drive a real Pi use fake provider keys and intercept every request; they
  spend nothing.
- Recipes marked ask-first call real model providers and need their credentials in the
  environment.
