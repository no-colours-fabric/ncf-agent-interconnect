#!/usr/bin/python3
"""One-session shared App Server trial using the installed macOS applications."""

import hashlib
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time


APP = Path("/Applications/ChatGPT.app")
CLI = APP / "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
MAIN = APP / "Contents/MacOS/ChatGPT"


def main_processes():
    result = subprocess.run(
        ["/usr/bin/pgrep", "-f", "^" + re.escape(str(MAIN)) + "([[:space:]]|$)"],
        capture_output=True, text=True,
    )
    if result.returncode not in (0, 1):
        raise RuntimeError("Не удалось определить, закрыт ли ChatGPT.")
    return [int(pid) for pid in result.stdout.split()]


def check_directory(directory):
    info = directory.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
            or info.st_mode & 0o022 or directory.resolve() != directory):
        raise RuntimeError("Каталог сокета принадлежит другому пользователю или доступен для записи извне.")


def check_endpoint(path):
    check_directory(path.parent)
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) and info.st_uid == os.getuid():
        private = Path("/tmp").resolve() / ("codex-daemon-" + str(os.getuid()))
        check_directory(private)
        hashed = hashlib.sha256(os.fsencode(path)).hexdigest()
        target = path.resolve(strict=True)
        if target != private / hashed or private.stat().st_mode & 0o077:
            raise RuntimeError("Адрес сокета отличается от адреса, который проверяет NCF.")
        info = target.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise RuntimeError("Проверка локального сокета не прошла (" + stat.filemode(info.st_mode) + ").")


def launch(profile, scratch, app_env=None, app_flags=(), electron_args=(), ready=None):
    endpoint = profile / "app-server-control/app-server-control.sock"
    endpoint.parent.mkdir(mode=0o700, exist_ok=True)
    check_directory(endpoint.parent)
    if os.path.lexists(endpoint):
        raise RuntimeError("Сокет уже существует. Тест остановлен, работающий сервер сохранён.")
    env = {**(os.environ if app_env is None else app_env), "CODEX_HOME": str(profile)}
    server = subprocess.Popen(
        [str(CLI), "app-server", "--listen", "unix://" + str(endpoint)], env=env, cwd=str(profile),
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, umask=0o077,
    )
    created_alias = None
    try:
        deadline = time.monotonic() + 15
        while not endpoint.is_socket():
            if server.poll() is not None or time.monotonic() >= deadline:
                raise RuntimeError("Комплектный App Server не открыл локальный сокет.")
            time.sleep(0.1)
        check_endpoint(endpoint)
        if endpoint.is_symlink():
            created_alias = endpoint.lstat()
        log = scratch / "startup.log"
        log.touch(mode=0o600)
        overrides = dict(app_env or {})
        overrides.update(CODEX_HOME=str(profile), CODEX_APP_SERVER_WS_URL="ws+unix://localhost" + str(endpoint) + ":/rpc")
        args = ["/usr/bin/open", "-W", *app_flags, "-a", str(APP)]
        for key, value in overrides.items():
            args += ["--env", key + "=" + value]
        args += ["--stdout", str(log), "--stderr", str(log)]
        if electron_args:
            args += ["--args", *electron_args]
        with subprocess.Popen(args) as gui, log.open(errors="replace") as stream:
            deadline = time.monotonic() + 30
            connected = False
            while gui.poll() is None and time.monotonic() < deadline:
                for line in stream:
                    if all(key in line for key in ("hostId=local", "next=connected", "transport=websocket")):
                        connected = True
                        break
                if connected:
                    break
                time.sleep(0.15)
            # Unlink while open. macOS can keep writing to its existing descriptors;
            # diagnostic output never becomes a retained chat log.
            log.unlink(missing_ok=True)
            if connected:
                print("ChatGPT подключён к общему серверу. Можно отправлять тестовое сообщение через NCF.", flush=True)
            else:
                print("Подключение ChatGPT к общему серверу не подтверждено. Завершите тест через ⌘Q.", flush=True)
            if ready:
                ready(connected)
            gui.wait()
            if gui.returncode or not connected:
                raise RuntimeError("Испытание завершилось без подтверждённого подключения.")
    finally:
        if server.poll() is None:
            server.terminate()
            try:
                server.wait(timeout=8)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
        if created_alias is not None and endpoint.is_symlink() and not endpoint.exists():
            current = endpoint.lstat()
            if (current.st_dev, current.st_ino) == (created_alias.st_dev, created_alias.st_ino):
                endpoint.unlink()


def run():
    profile = Path.home() / ".codex-work"
    if not CLI.is_file() or not (profile / "config.toml").is_file():
        raise RuntimeError("Комплектный CLI или текущий профиль ChatGPT Work отсутствует.")
    if main_processes():
        print("Выйдите из ChatGPT через ⌘Q. Этот Терминал запустит его снова.", flush=True)
        while main_processes():
            time.sleep(0.3)
    print("Запускаю установленный ChatGPT. Оставьте Терминал открытым до конца проверки.", flush=True)
    with tempfile.TemporaryDirectory(prefix="ncf-live-") as directory:
        launch(profile, Path(directory))
    print("Тест завершён. ChatGPT можно открыть обычным значком.", flush=True)


if __name__ == "__main__":
    # Terminal can interrupt the wait before launch. During a run, quit ChatGPT first.
    try:
        run()
    except (OSError, RuntimeError) as error:
        sys.exit(str(error))
