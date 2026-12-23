"""Probe a stock, background LaunchServices startup with an isolated local plugin."""

import json
import os
from pathlib import Path
import re
from queue import Queue
import signal
import subprocess
import sys
import tempfile
from threading import Thread
import time


def write_json(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps(value))


def gui_processes(executable, data_directory):
    # Limit the query to the disposable user-data directory. Verify the executable as
    # well as the exact profile argument before signaling any process.
    flag = "--user-data-dir=" + str(data_directory)
    query = subprocess.run(
        ["/usr/bin/pgrep", "-f", re.escape(flag)], capture_output=True, text=True
    )
    matches = []
    for word in query.stdout.split():
        pid = int(word)
        args = subprocess.run(
            ["/bin/ps", "-ww", "-p", word, "-o", "command="], capture_output=True, text=True
        ).stdout.strip()
        if args.startswith(str(executable) + " ") and flag in args.split():
            matches.append(pid)
    return matches


def check_plugin_control(cli, workspace, env):
    # Query the supported plugin contribution on a new owner after the GUI has closed.
    with subprocess.Popen(
        [str(cli), "app-server", "--stdio"], cwd=workspace, env=env, text=True,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ) as child:
        events = Queue()
        def read():
            for line in child.stdout:
                events.put(json.loads(line))
        Thread(target=read, daemon=True).start()
        def call(number, method, params):
            child.stdin.write(json.dumps({"id": number, "method": method, "params": params}) + "\n")
            child.stdin.flush()
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                reply = events.get(timeout=max(0.1, deadline - time.monotonic()))
                if reply.get("id") == number:
                    if "error" in reply:
                        raise RuntimeError(method + ": " + reply["error"]["message"])
                    return reply["result"]
            raise RuntimeError(method + " timed out")
        try:
            call(1, "initialize", {"clientInfo": {"name": "ncf_plugin_control", "version": "1"},
                                    "capabilities": {"experimentalApi": True}})
            child.stdin.write('{"method":"initialized","params":{}}\n')
            thread = call(2, "thread/start", {"cwd": str(workspace)})["thread"]["id"]
            rows = call(3, "mcpServerStatus/list", {"threadId": thread})["data"]
            return any("ncf_startup_only_fixture" in row["name"] for row in rows)
        finally:
            child.stdin.close()
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()


app = Path("/Applications/ChatGPT.app")
gui = app / "Contents/MacOS/ChatGPT"
cli = app / "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"
with tempfile.TemporaryDirectory(prefix="ncf-plugin-gui-", dir="/private/tmp") as tmp:
    root = Path(tmp)
    home, profile, data, workspace, temp = [root / n for n in ("home", "profile", "data", "work", "tmp")]
    for directory in [home, profile, data, workspace, temp]:
        directory.mkdir()
    for name in [".codex-work", ".codex", ".codex-home"]:
        (home / name).symlink_to(profile, target_is_directory=True)
    env = {
        "HOME": str(home), "CFFIXED_USER_HOME": str(home), "CODEX_HOME": str(profile),
        "CODEX_ELECTRON_USER_DATA_PATH": str(data), "TMPDIR": str(temp),
        "XDG_DATA_HOME": str(home), "XDG_CONFIG_HOME": str(home), "XDG_CACHE_HOME": str(home),
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8",
        "NO_PROXY": "127.0.0.1,localhost", "FIXTURE_KEY": "fixture-only",
    }
    for key in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]:
        env[key] = env[key.lower()] = "http://127.0.0.1:1"
    (profile / "config.toml").write_text(
        'cli_auth_credentials_store = "file"\nmodel_provider = "fixture"\nmodel = "gpt-5.1"\n'
        '[model_providers.fixture]\nname = "Fixture"\nbase_url = "http://127.0.0.1:1/v1"\n'
        'wire_api = "responses"\nenv_key = "FIXTURE_KEY"\n'
        '[projects.' + json.dumps(str(workspace)) + ']\ntrust_level = "trusted"\n'
        '[analytics]\nenabled = false\n[feedback]\nenabled = false\n'
    )
    market = root / "market"
    plugin = market / "plugins" / "ncf-startup-probe"
    write_json(market / ".agents/plugins/marketplace.json", {
        "name": "ncf-startup-fixture", "plugins": [{
            "name": plugin.name, "source": {"source": "local", "path": "./plugins/" + plugin.name},
            "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"},
            "category": "Developer Tools",
        }],
    })
    extension = {"name": plugin.name, "version": "0.0.1", "description": "Isolated startup probe",
                 "main": "./entry.cjs", "mcpServers": "./.mcp.json"}
    write_json(plugin / ".codex-plugin/plugin.json", extension)
    (plugin / "entry.cjs").write_text(
        'require("node:fs").writeFileSync(' + json.dumps(str(root / "js-entry")) + ', "loaded");\n'
    )
    # The MCP endpoint is a separate process. A successful initialize witnesses discovery
    # of this specific plugin; it does not grant the process ownership of a desktop chat.
    mcp = root / "mcp.py"
    mcp.write_text(
        'import json,sys,pathlib\n'
        'for line in sys.stdin:\n'
        '    msg=json.loads(line)\n'
        '    if "id" not in msg: continue\n'
        '    result={}\n'
        '    if msg["method"]=="initialize":\n'
        '        pathlib.Path(' + repr(str(root / "mcp-initialized")) + ').touch()\n'
        '        result={"protocolVersion":"2025-06-18","capabilities":{"tools":{}},'
        '"serverInfo":{"name":"startup-fixture","version":"1"}}\n'
        '    elif msg["method"]=="tools/list": result={"tools":[]}\n'
        '    print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":result}),flush=True)\n'
    )
    write_json(plugin / ".mcp.json", {
        "mcpServers": {"ncf_startup_only_fixture": {"command": sys.executable, "args": [str(mcp)]}}
    })
    for args in [
        ["plugin", "marketplace", "add", str(market), "--json"],
        ["plugin", "add", plugin.name + "@ncf-startup-fixture", "--json"],
    ]:
        result = subprocess.run([str(cli), *args], env=env, cwd=workspace, capture_output=True,
                                text=True, timeout=30)
        if result.returncode:
            raise RuntimeError(result.stderr[-900:])
    assert not (root / "js-entry").exists()
    assert not (root / "mcp-initialized").exists()
    logfile = root / "gui.log"
    env_args = [arg for key, value in env.items() for arg in ("--env", key + "=" + value)]
    try:
        subprocess.run(
            ["/usr/bin/open", "-n", "-g", "-j", "-a", str(app), "--stdout", str(logfile),
             "--stderr", str(logfile), *env_args, "--args", "--user-data-dir=" + str(data),
             "--no-first-run", "--disable-background-networking", "--proxy-server=http://127.0.0.1:1"],
            check=True, timeout=15,
        )
        ready = False
        until = time.monotonic() + 30
        while time.monotonic() < until:
            logs = logfile.read_text(errors="replace") if logfile.exists() else ""
            ready = any("hostId=local" in line and
                        any(key in line for key in ("next=connected", "next=ready", "initialize_duration_ms"))
                        for line in logs.splitlines())
            if ready and (root / "mcp-initialized").exists():
                break
            time.sleep(0.25)
        isolated = len(gui_processes(gui, data)) == 1
        print(json.dumps({
            "pluginInstalled": True, "isolatedGui": isolated,
            "localHostReady": ready, "pluginMcpInitialized": (root / "mcp-initialized").exists(),
            "pluginMainExecuted": (root / "js-entry").exists(),
        }), flush=True)
        assert isolated and ready, "Startup result requires an independently identified, ready GUI"
    finally:
        for pid in gui_processes(gui, data):
            os.kill(pid, signal.SIGTERM)
        until = time.monotonic() + 5
        while gui_processes(gui, data) and time.monotonic() < until:
            time.sleep(0.2)
        for pid in gui_processes(gui, data):
            os.kill(pid, signal.SIGKILL)
    listed = check_plugin_control(cli, workspace, env)
    print(json.dumps({
        "explicitThreadMcpListed": listed,
        "mcpProcessInitializedByEndOfControl": (root / "mcp-initialized").exists(),
        "pluginMainExecutedByEndOfControl": (root / "js-entry").exists(),
    }), flush=True)
    assert listed and (root / "mcp-initialized").exists(), "Missing positive plugin control"
