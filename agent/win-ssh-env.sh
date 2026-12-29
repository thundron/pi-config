# Sourced automatically via BASH_ENV in Pi worker subshells on Windows so
# `ssh`, `scp`, `sftp`, and `ssh-add` use Windows OpenSSH (which talks to the
# Windows `ssh-agent` service) instead of MSYS2 `/usr/bin/ssh`.
if [ -x /c/Windows/System32/OpenSSH/ssh.exe ]; then
  ssh() { /c/Windows/System32/OpenSSH/ssh.exe "$@"; }
  scp() { /c/Windows/System32/OpenSSH/scp.exe "$@"; }
  sftp() { /c/Windows/System32/OpenSSH/sftp.exe "$@"; }
  ssh-add() { /c/Windows/System32/OpenSSH/ssh-add.exe "$@"; }
  export -f ssh scp sftp ssh-add 2>/dev/null || true
fi
