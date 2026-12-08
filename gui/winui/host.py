"""Private stdio control channel for the Windows desktop app."""

import json
import os
import sys
import threading
from pathlib import Path

if not getattr(sys, "frozen", False):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services/archive/src"))

_protocol_out = sys.stdout
sys.stdout = sys.stderr

from cca.api.server import create_server
from cca.lifecycle import init_archive


def load_settings(config_path):
    try:
        settings = json.loads(config_path.read_text("utf-8"))
        if not isinstance(settings, dict):
            settings = {}
    except (OSError, ValueError):
        settings = {}
    root = os.environ.get("CCA_ARCHIVE_ROOT") or settings.get("archive_root")
    if not isinstance(root, str) or not root:
        root = Path.home() / "Documents/CCA Archive"
    return str(Path(root).expanduser().resolve()), bool(settings.get("auto_start", True))


def main():
    config_path = Path(os.environ.get("APPDATA", Path.home())) / "CCA" / "gui.json"
    root, auto_start = load_settings(config_path)
    port = int(os.environ.get("CCA_GUI_PORT", "8765"))
    if not 1 <= port <= 65535:
        raise ValueError("Invalid loopback port.")
    server = None
    render_task = None

    try:
        for line in sys.stdin.buffer:
            response = {}
            try:
                request = json.loads(line)
                action = request["action"]
                if action == "settings":
                    response = {"root": root, "auto_start": auto_start, "port": port}
                elif action == "save":
                    new_root = request.get("root")
                    if not isinstance(new_root, str) or not new_root.strip():
                        raise ValueError("Archive folder path must be a non-empty string.")
                    new_root = str(Path(new_root.strip()).expanduser().resolve())
                    if server and new_root != root:
                        raise ValueError("Stop the server before changing the archive folder.")
                    new_settings = {
                        "archive_root": new_root,
                        "auto_start": bool(request.get("auto_start", True)),
                    }
                    config_path.parent.mkdir(parents=True, exist_ok=True)
                    temporary = config_path.with_suffix(".tmp")
                    temporary.write_text(json.dumps(new_settings, indent=2), "utf-8")
                    temporary.replace(config_path)
                    root, auto_start = new_root, new_settings["auto_start"]
                elif action == "start" and server is None:
                    info = init_archive(root)
                    instance = create_server(root, host="127.0.0.1", port=port, multi_account=True)
                    try:
                        instance.service.enable_async_rendering()
                        instance.start_in_thread()
                    except Exception:
                        instance.stop()
                        raise
                    server = instance
                    render_task = threading.Thread(
                        target=server.service.account_router.render_all,
                        daemon=True, name="cca-startup-render",
                    )
                    render_task.start()
                    response = {
                        "pairing_code": info["pairing_code"] or "",
                        "pairing_code_pending": info["pairing_code_pending"],
                    }
                elif action == "stop":
                    if server:
                        if render_task:
                            render_task.join(timeout=10)
                        server.stop()
                        server = None
                elif action == "pair" and server:
                    response = {"pairing_code": server.service.pairing.issue_code(rotate=True)["pairing_code"]}
                elif action == "status" and server:
                    status = server.service.account_router.status()
                    response = {key: status.get(key, 0) for key in ("conversations", "events")}
                else:
                    raise ValueError("The command is unavailable in the current service state.")
            except Exception as exc:
                response = {"error": str(exc) or type(exc).__name__}
            print(json.dumps(response), file=_protocol_out, flush=True)
    finally:
        if server:
            if render_task:
                render_task.join(timeout=10)
            server.stop()


if __name__ == "__main__":
    main()
