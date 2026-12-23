"""Open the signed scratch GUI before its previously configured local server is available."""

import asyncio
from contextlib import nullcontext
import ctypes
import errno
import json
import os
from pathlib import Path
import plistlib
import select
import signal
import socket
import subprocess
import sys
import tempfile
import time
import uuid


def activated_socket():
    descriptors = ctypes.POINTER(ctypes.c_int)()
    count = ctypes.c_size_t()
    error = ctypes.CDLL("/usr/lib/system/liblaunch.dylib").launch_activate_socket(
        b"Owner", ctypes.byref(descriptors), ctypes.byref(count))
    if error or count.value != 1:
        raise RuntimeError("The disposable service did not receive exactly one launchd socket")
    fd = descriptors[0]
    ctypes.CDLL(None).free(descriptors)
    return socket.socket(fileno=fd)


async def activate_on_connection(root, env, start, stop, hold, managed=False):
    listener = root / "ncf-listener.sock"
    helper = Path(__file__).with_name("isolated-gui-witness.py")
    backend = None
    endpoint = None
    lock = asyncio.Lock()
    connections = set()
    count = 0
    libc = ctypes.CDLL(None)
    async def copy(reader, writer):
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
        if writer.can_write_eof():
            try:
                writer.write_eof()
            except OSError as error:
                if error.errno != errno.ENOTCONN:
                    raise
    async def accept(reader, writer):
        nonlocal backend, endpoint, count
        task = asyncio.current_task()
        connections.add(task)
        backend_writer = None
        try:
            fd = writer.get_extra_info("socket").fileno()
            uid, gid = ctypes.c_uint(), ctypes.c_uint()
            if libc.getpeereid(fd, ctypes.byref(uid), ctypes.byref(gid)) or uid.value != os.getuid():
                return
            async with lock:
                if backend is None:
                    backend, endpoint = await asyncio.to_thread(start)
            upstream, backend_writer = await asyncio.open_unix_connection(str(endpoint))
            count += 1
            await asyncio.gather(copy(reader, backend_writer), copy(upstream, writer))
        except (ConnectionError, BrokenPipeError):
            pass
        finally:
            if backend_writer:
                backend_writer.close()
            writer.close()
            connections.remove(task)
    if managed:
        stop_request = asyncio.Event()
        asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, stop_request.set)
        inherited = activated_socket()
        assert inherited.getsockname() == str(listener)
        async with await asyncio.start_unix_server(accept, sock=inherited):
            (root / "activation-started").touch(exist_ok=False)
            try:
                await stop_request.wait()
            finally:
                for task in list(connections):
                    task.cancel()
                if connections:
                    await asyncio.gather(*connections, return_exceptions=True)
                stop(backend)
                (root / "activation-stopped").touch(exist_ok=False)
        return
    async with await asyncio.start_unix_server(accept, str(listener)) as service:
        listener.chmod(0o600)
        gui = await asyncio.create_subprocess_exec(sys.executable, str(helper), "--fixture-listener",
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, env=env)
        try:
            assert (await asyncio.wait_for(gui.stdout.readline(), 45)).strip() == b"connected"
            assert backend is not None and backend.poll() is None and count > 0
            if hold:
                print("connected", flush=True)
                await asyncio.to_thread(sys.stdin.readline)
            else:
                print(json.dumps({"backendStartedOnGuiConnection": True, "originalGuiConnected": True,
                                  "tcpListeners": 0}))
        finally:
            gui.stdin.close()
            try:
                await asyncio.wait_for(gui.wait(), 45)
                assert gui.returncode == 0
            finally:
                service.close()
                for task in list(connections):
                    task.cancel()
                if connections:
                    await asyncio.gather(*connections, return_exceptions=True)
                stop(backend)


def launchd_trial(root, env, hold):
    label = "local.ncf.fixture." + uuid.uuid4().hex
    domain = "gui/" + str(os.getuid())
    listener = root / "ncf-listener.sock"
    for marker in ("activation-started", "activation-stopped"):
        (root / marker).unlink(missing_ok=True)
    plist = root / (label + ".plist")
    plist.write_bytes(plistlib.dumps({
        "Label": label,
        "ProgramArguments": [sys.executable, str(Path(__file__).resolve()), "--launchd-child"],
        "EnvironmentVariables": env,
        "WorkingDirectory": str(root),
        "Sockets": {"Owner": {"SockPathName": str(listener), "SockPathMode": 0o600, "SockType": "stream"}},
        "StandardErrorPath": str(root / "launchd-fixture.stderr"),
    }))
    cmd = "/bin/launchctl"
    subprocess.run([cmd, "bootstrap", domain, str(plist)], check=True)
    try:
        assert listener.is_socket() and listener.stat().st_uid == os.getuid() and not listener.stat().st_mode & 0o077
        assert not (root / "activation-started").exists()
        helper = Path(__file__).with_name("isolated-gui-witness.py")
        with subprocess.Popen([sys.executable, str(helper), "--fixture-listener"], text=True,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env) as gui:
            try:
                if not select.select([gui.stdout], [], [], 40)[0] or gui.stdout.readline().strip() != "connected":
                    raise RuntimeError("The GUI did not connect through the temporary launchd job")
                assert (root / "activation-started").is_file()
                if hold:
                    print("connected", flush=True)
                    sys.stdin.readline()
                else:
                    print(json.dumps({"osSocketActivatedService": True, "guiStartedBackend": True}))
            finally:
                gui.stdin.close()
                gui.wait(timeout=45)
    finally:
        subprocess.run([cmd, "bootout", domain + "/" + label], check=True)
        deadline = time.monotonic() + 15
        while (root / "activation-started").exists() and not (root / "activation-stopped").exists():
            if time.monotonic() >= deadline:
                raise RuntimeError("The disposable activation job has not confirmed shutdown")
            time.sleep(0.05)


def main():
    cli = Path("/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex")
    managed = sys.argv[1:] == ["--launchd-child"]
    prepared = managed or "--prepared-profile" in sys.argv
    if prepared:
        fixture = Path(os.environ["CODEX_HOME"]).resolve(strict=True).parent
        assert fixture.parent == Path("/private/tmp") and fixture.name.startswith("ncf-js-owner-")
        assert fixture.stat().st_uid == os.getuid() and not (fixture.stat().st_mode & 0o077)
        assert Path(os.environ["HOME"]).resolve() == fixture / "home"
        context = nullcontext(fixture)
    else:
        context = tempfile.TemporaryDirectory(prefix="ncf-js-owner-", dir="/private/tmp")
    with context as tmp:
        root = Path(tmp).resolve()
        home, profile = root / "home", root / "profile"
        home.mkdir(exist_ok=prepared)
        profile.mkdir(exist_ok=prepared)
        directory = profile / "app-server-control"
        directory.mkdir(mode=0o700, exist_ok=prepared)
        alias = directory / "app-server-control.sock"
        env = dict(HOME=str(home), CFFIXED_USER_HOME=str(home), CODEX_HOME=str(profile),
                   PATH="/usr/bin:/bin:/usr/sbin:/sbin", LANG="en_US.UTF-8", TMPDIR=str(root),
                   FIXTURE_KEY="fixture-only", NO_PROXY="127.0.0.1,localhost")
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
            env[key] = "http://127.0.0.1:1"
        def start():
            proc = subprocess.Popen([str(cli), "app-server", "--listen", "unix://" + str(alias)],
                                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, env=env, cwd=profile, umask=0o077)
            try:
                deadline = time.monotonic() + 12
                while not alias.is_socket():
                    if proc.poll() is not None or time.monotonic() >= deadline:
                        raise RuntimeError("The isolated foreground owner did not start")
                    time.sleep(0.05)
                return proc, alias.resolve(strict=True)
            except BaseException:
                stop(proc)
                raise
        def stop(proc):
            if proc and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
        if managed:
            asyncio.run(activate_on_connection(root, env, start, stop, False, managed=True))
            return
        if "--launchd" in sys.argv:
            launchd_trial(root, env, prepared)
            return
        if prepared or sys.argv[1:] == ["--activate-on-connect"]:
            asyncio.run(activate_on_connection(root, env, start, stop, prepared))
            return
        first, endpoint = start()
        stop(first)
        # Some servers leave a defunct socket. Remove only this closed fixture's
        # socket and its alias, keeping the same address for the next instance.
        if endpoint.exists():
            assert endpoint.is_socket() and endpoint.stat().st_uid == os.getuid()
            endpoint.unlink()
        if alias.is_symlink():
            assert alias.resolve() == endpoint
            alias.unlink()
        helper = Path(__file__).with_name("isolated-gui-witness.py")
        server = None
        with subprocess.Popen([sys.executable, str(helper), "--service-starts-later", str(endpoint)],
                              text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env) as gui:
            try:
                def wait_line(expected, timeout):
                    if not select.select([gui.stdout], [], [], timeout)[0]:
                        raise RuntimeError("No " + expected + " event in the fixture observation window")
                    if gui.stdout.readline().strip() != expected:
                        raise RuntimeError("The GUI witness did not observe " + expected)
                wait_line("waiting", 30)
                server, restored = start()
                assert restored == endpoint
                # Launch an independent GUI only after the same server is ready.
                with subprocess.Popen([sys.executable, str(helper)], text=True,
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env) as control:
                    try:
                        if not select.select([control.stdout], [], [], 35)[0] or control.stdout.readline().strip() != "connected":
                            raise RuntimeError("The ready-server positive control did not connect")
                    finally:
                        control.stdin.close()
                        control.wait(timeout=45)
                if not select.select([gui.stdout], [], [], 55)[0]:
                    raise RuntimeError("No final state from the original GUI fixture")
                observed = gui.stdout.readline().strip()
                assert observed in ("connected", "still-disconnected")
                print(json.dumps({"guiStartedFirst": True, "sameGuiFinalState": observed,
                                  "subsequentGuiConnectedToSameEndpoint": True}))
            finally:
                gui.stdin.close()
                try:
                    gui.wait(timeout=75)
                finally:
                    stop(server)


if __name__ == "__main__":
    main()
