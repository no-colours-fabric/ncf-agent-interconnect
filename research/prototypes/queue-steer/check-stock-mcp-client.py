"""Check asynchronous MCP notification receipt and the native RPC boundary on a disposable Mac GUI."""

import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
import time

BUNDLED_CLI = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"

def mcp_probe(evidence, native_method):
    # The desktop can initialize more than one MCP client during startup.
    # Keep each handshake and its replies in its own evidence file.
    evidence = evidence.with_name(f"{evidence.name}-{os.getpid()}.json")

    def emit(packet):
        print(json.dumps({"jsonrpc": "2.0", **packet}), flush=True)

    snapshot = {"initialized": False, "ping": False, "parent": os.getppid(),
                "fixturePluginEnv": os.environ.get("NCF_FIXTURE_CHILD") == "plugin"}
    for line in sys.stdin:
        message = json.loads(line)
        method = message.get("method")
        if method == "initialize":
            params = message["params"]
            capabilities = params.get("capabilities", {})
            snapshot.update(client=params["clientInfo"]["name"],
                            protocol=params["protocolVersion"],
                            capabilities=sorted(capabilities),
                            experimental=sorted(capabilities.get("experimental", {})))
            emit({"id": message["id"], "result": {"protocolVersion": params["protocolVersion"],
                  "capabilities": {"tools": {}, "resources": {"listChanged": True}, "logging": {}},
                  "serverInfo": {"name": "ncf-stock-probe", "version": "1"}}})
        elif method == "notifications/initialized":
            snapshot["initialized"] = True
            emit({"id": "stock-ping", "method": "ping", "params": {}})
        elif method == "tools/list":
            emit({"id": message["id"], "result": {"tools": []}})
        elif method == "resources/list":
            resources = [{"uri": "ncf-qa://stock/one", "name": "one"}] if snapshot.get("resourceAdded") else []
            emit({"id": message["id"], "result": {"resources": resources}})
        elif method == "resources/templates/list":
            emit({"id": message["id"], "result": {"resourceTemplates": []}})
        elif method == "ping":
            emit({"id": message["id"], "result": {}})
        elif not method and message.get("id") == "stock-ping":
            snapshot["ping"] = message.get("result") == {}
            snapshot["pingError"] = message.get("error", {}).get("code")
            if snapshot["ping"] and native_method:
                # A separate negative control on the isolated connection. No chat contents requested.
                emit({"id": "stock-list", "method": "thread/loaded/list", "params": {}})
            elif snapshot["ping"]:
                snapshot["resourceAdded"] = True
                emit({"method": "notifications/message", "params": {
                    "level": "info", "logger": "NCF_STOCK_RESOURCE_EVENT_CONTROL", "data": "fixture"}})
                emit({"method": "notifications/resources/list_changed"})
        elif not method and message.get("id") == "stock-list":
            error = message.get("error", {})
            snapshot["nativeList"] = {"hasResult": "result" in message,
                                      "errorCode": error.get("code"), "errorMessage": error.get("message")}
        elif method and "id" in message:
            emit({"id": message["id"], "error": {"code": -32601, "message": "Method not found"}})
        temporary = evidence.with_suffix(".new")
        temporary.write_text(json.dumps(snapshot))
        temporary.replace(evidence)


def notification_witness(profile, output):
    marker, changed = "NCF_STOCK_RESOURCE_EVENT_CONTROL", "MCP server resource list changed"
    found = {marker: marker in output, changed: changed in output}
    for db in profile.glob("logs_*.sqlite"):
        try:
            with sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=0.2) as conn:
                for value in found:
                    if not found[value]:
                        found[value] = conn.execute(
                            "select 1 from logs where instr(feedback_log_body, ?) > 0 limit 1",
                            (value,)).fetchone() is not None
        except sqlite3.OperationalError:
            continue
    return {"mcpLog": found[marker], "resourceChanged": found[changed]}


def launch_witness(parent, gui, profile):
    # Read only the command line of this trial's descendant that launched the test plugin.
    def ps(pid, field):
        p = subprocess.run(["/bin/ps", "-p", str(pid), "-o", field + "="],
                           text=True, capture_output=True, check=False)
        return p.stdout.strip()

    ancestor = parent
    for _ in range(8):
        if ancestor == gui:
            break
        ppid = ps(ancestor, "ppid")
        if not ppid.isdigit() or int(ppid) <= 1:
            return {"owned": False}
        ancestor = int(ppid)
    if ancestor != gui:
        return {"owned": False}
    cmd = ps(parent, "command")
    plugin_tools = re.findall(r"--plugin-mcp-launch-cwd\s+[\w.@-]+\s+([\w-]+)", cmd)
    return {"owned": True, "appServer": " app-server" in cmd,
            "bundledCli": BUNDLED_CLI in cmd,
            "pluginLaunchCwd": plugin_tools,
            "toolLaunchCwd": re.findall(r"--mcp-launch-cwd\s+([\w-]+)", cmd),
            "controlSocket": (profile / "app-server-control/app-server-control.sock").is_socket()}


def desktop_trial(native_method, selection=None):
    app = "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"
    with tempfile.TemporaryDirectory(prefix="ncf-stock-mcp-", dir="/private/tmp") as tmp:
        root = Path(tmp)
        home, profile, data, workspace, scratch = [root / p for p in ("home", "profile", "data", "work", "tmp")]
        for directory in (home, profile, data, workspace, scratch):
            directory.mkdir(mode=0o700)
        for name in (".codex", ".codex-work", ".codex-home"):
            (home / name).symlink_to(profile, target_is_directory=True)
        env = {"HOME": str(home), "CFFIXED_USER_HOME": str(home), "TMPDIR": str(scratch),
               "CODEX_HOME": str(profile), "CODEX_ELECTRON_USER_DATA_PATH": str(data),
               "XDG_CONFIG_HOME": str(home), "XDG_DATA_HOME": str(home), "XDG_CACHE_HOME": str(home),
               "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8",
               "FIXTURE_KEY": "local-fixture", "NO_PROXY": "127.0.0.1,localhost",
               "RUST_LOG": "warn,codex_rmcp_client::logging_client_handler=info"}
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
            env[key] = env[key.lower()] = "http://127.0.0.1:1"
        if selection == "desktop":
            env["CODEX_CLI_PATH"] = BUNDLED_CLI
        evidence = root / "mcp-result"
        args = [str(Path(__file__).resolve()), "--mcp", str(evidence)]
        if native_method:
            args.append("--native-method")
        (profile / "config.toml").write_text(
            'cli_auth_credentials_store = "file"\nmodel = "gpt-5.1"\nmodel_provider = "fixture"\n'
            '[model_providers.fixture]\nname = "Fixture"\nbase_url = "http://127.0.0.1:1/v1"\n'
            'wire_api = "responses"\nenv_key = "FIXTURE_KEY"\n'
            '[projects.' + json.dumps(str(workspace)) + ']\ntrust_level = "trusted"\n'
            '[analytics]\nenabled = false\n[feedback]\nenabled = false\n'
            '[mcp_servers.ncf_stock_probe]\ncommand = ' + json.dumps(sys.executable) +
            '\nargs = ' + json.dumps(args) + '\n' +
            ('[mcp_servers.ncf_stock_probe.env]\nNCF_FIXTURE_CHILD = "plugin"\nCODEX_CLI_PATH = '
             + json.dumps(BUNDLED_CLI) + '\n' if selection == "plugin" else ''))
        log = root / "log"
        with log.open("w") as stream:
            child = subprocess.Popen([app, "--user-data-dir=" + str(data), "--no-first-run",
                                      "--disable-background-networking", "--proxy-server=http://127.0.0.1:1"],
                                     env=env, cwd=workspace, stdin=subprocess.DEVNULL, stdout=stream, stderr=stream)
            try:
                limit = time.monotonic() + 45
                result = {}
                observed = []
                while child.poll() is None and time.monotonic() < limit:
                    text = log.read_text(errors="replace")
                    observed = [json.loads(path.read_text()) for path in root.glob("mcp-result-*.json")]
                    if observed:
                        result = max(observed, key=lambda item: (
                            "nativeList" in item, bool(item.get("resourceAdded")), bool(item.get("ping"))))
                    if "transportKind=stdio" in text and (
                        "nativeList" in result if native_method else
                        result.get("resourceAdded") and all(notification_witness(profile, text).values())
                    ):
                        break
                    time.sleep(0.2)
                text = log.read_text(errors="replace")
                stdio = any("outcome=success" in line and "transportKind=stdio" in line
                            for line in text.splitlines())
                own_data = (data / "Local State").exists() or (data / "SingletonLock").is_symlink()
                websocket = any("outcome=success" in line and "transportKind=websocket" in line
                                for line in text.splitlines())
                witness = notification_witness(profile, text)
                passed = (result.get("nativeList", {}).get("errorCode") == -32601 if native_method
                          else result.get("resourceAdded") and all(witness.values()))
                launch = None
                if selection:
                    launch = [launch_witness(pid, child.pid, profile) for pid in
                              sorted({item["parent"] for item in observed if item.get("initialized")})]
                print(json.dumps({"guiPid": child.pid, "stdioHandshake": stdio,
                                  "ownUserData": own_data, "websocketHandshake": websocket,
                                  "case": "nativeMethod" if native_method else "resourceSignal",
                                  "mcpClientsObserved": len(observed), "mcp": result,
                                  "receiverWitness": witness, "selection": selection,
                                  "launch": launch}), flush=True)
                if selection:
                    expected_tool_options = selection != "desktop"
                    passed = (passed and len(launch) == 1 and launch[0].get("owned")
                              and launch[0].get("appServer") and launch[0].get("bundledCli")
                              and bool(launch[0].get("pluginLaunchCwd")) == expected_tool_options
                              and bool(launch[0].get("toolLaunchCwd")) == expected_tool_options
                              and not launch[0]["controlSocket"]
                              and result.get("fixturePluginEnv") == (selection == "plugin"))
                return bool(stdio and own_data and not websocket and result.get("ping") and passed
                            and child.poll() is None)
            finally:
                if child.poll() is None:
                    child.terminate()
                child.wait(timeout=15)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--mcp"]:
        mcp_probe(Path(sys.argv[2]), "--native-method" in sys.argv[3:])
    elif sys.argv[1:] == ["--compare-launch-options"]:
        results = [desktop_trial(False, option) for option in ("stock", "plugin", "desktop")]
        sys.exit(0 if all(results) else 1)
    else:
        sys.exit(0 if desktop_trial("--native-method" in sys.argv[1:]) else 1)
