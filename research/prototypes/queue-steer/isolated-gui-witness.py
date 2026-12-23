"""Hold one disposable macOS GUI on a private test owner until stdin closes."""

import os
import hashlib
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time


def main():
    app = Path("/Applications/ChatGPT.app")
    executable = app / "Contents/MacOS/ChatGPT"
    profile = Path(os.environ["CODEX_HOME"]).resolve(strict=True)
    assert profile.name == "profile" and profile.parent.name.startswith("ncf-js-owner-")
    home = Path(os.environ["HOME"]).resolve(strict=True)
    assert home == profile.parent / "home"
    alias = profile / "app-server-control/app-server-control.sock"
    wait_for_service = len(sys.argv) == 3 and sys.argv[1] == "--service-starts-later"
    if wait_for_service:
        endpoint = Path(sys.argv[2])
        short = Path("/private/tmp") / ("codex-daemon-" + str(os.getuid())) / hashlib.sha256(os.fsencode(alias)).hexdigest()
        assert endpoint in (alias, short) and not endpoint.exists()
    elif sys.argv[1:] == ["--fixture-listener"]:
        endpoint = profile.parent / "ncf-listener.sock"
        assert endpoint.is_socket() and endpoint.stat().st_uid == os.getuid()
        assert endpoint.stat().st_mode & 0o077 == 0
    else:
        endpoint = alias.resolve(strict=True)
        assert endpoint.is_socket()
    with tempfile.TemporaryDirectory(prefix="gui-", dir=profile.parent) as scratch:
        root = Path(scratch)
        data = root / "desktop"
        data.mkdir()
        flag = "--user-data-dir=" + str(data)
        log = root / "startup.log"
        log.touch(mode=0o600)
        def exact_instances():
            pids = subprocess.run(["/usr/bin/pgrep", "-f", re.escape(flag)],
                                  text=True, capture_output=True)
            if pids.returncode not in (0, 1):
                raise RuntimeError("Cannot identify the disposable instance")
            found = []
            for pid in pids.stdout.split():
                args = subprocess.run(["/bin/ps", "-ww", "-p", pid, "-o", "command="],
                                      text=True, capture_output=True).stdout.strip()
                if args.startswith(str(executable) + " ") and flag in args.split():
                    found.append(int(pid))
            return found
        assert not exact_instances()
        env = dict(os.environ, CFFIXED_USER_HOME=str(home), CODEX_ELECTRON_USER_DATA_PATH=str(data),
                   CODEX_APP_SERVER_WS_URL="ws+unix://localhost" + str(endpoint) + ":/rpc")
        for name in (".codex", ".codex-work", ".codex-home"):
            alias = home / name
            if not alias.exists():
                alias.symlink_to(profile, target_is_directory=True)
            assert alias.resolve() == profile
        try:
            # The endpoint is inherited by the opener. No endpoint argument is passed to the GUI.
            overrides = {key: env[key] for key in ("HOME", "CFFIXED_USER_HOME", "CODEX_HOME",
                         "CODEX_ELECTRON_USER_DATA_PATH", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
                         "NO_PROXY", "FIXTURE_KEY")}
            args = [part for key, value in overrides.items() for part in ("--env", key + "=" + value)]
            subprocess.run(["/usr/bin/open", "-n", "-g", "-j", "-a", str(app), "--stdout", str(log),
                            "--stderr", str(log), *args, "--args", flag, "--no-first-run",
                            "--disable-background-networking", "--proxy-server=http://127.0.0.1:1"],
                           check=True, env=env, timeout=15)
            deadline = time.monotonic() + (45 if wait_for_service else 30)
            initial_pid = None
            while time.monotonic() < deadline:
                lines = log.read_text(errors="replace").splitlines()
                connected = any(all(k in line for k in ("hostId=local", "next=connected", "transport=websocket"))
                                for line in lines)
                instances = exact_instances()
                if wait_for_service and initial_pid is None and len(instances) == 1 and any(
                    "hostId=local" in line and "transport=websocket" in line for line in lines
                ):
                    assert not connected and not endpoint.exists()
                    initial_pid = instances[0]
                    print("waiting", flush=True)
                if connected and len(instances) == 1:
                    if wait_for_service:
                        assert instances[0] == initial_pid
                    print("connected", flush=True)
                    sys.stdin.readline()
                    return
                time.sleep(0.1)
            states = {match.group(1) for line in lines if "hostId=local" in line
                      for match in re.finditer(r"\bnext=([a-zA-Z]+)\b", line)}
            if (wait_for_service and initial_pid and exact_instances() == [initial_pid]
                    and "disconnected" in states and "connected" not in states):
                print("still-disconnected", flush=True)
                sys.stdin.readline()
                return
            raise RuntimeError("The isolated signed GUI did not report a shared WebSocket connection; "
                               "observed local states: " + ", ".join(sorted(states)))
        finally:
            for pid in exact_instances():
                os.kill(pid, signal.SIGTERM)
            deadline = time.monotonic() + 10
            while exact_instances() and time.monotonic() < deadline:
                time.sleep(0.1)
            if exact_instances():
                raise RuntimeError("The verified disposable GUI has not exited")


if __name__ == "__main__":
    main()
