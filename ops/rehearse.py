"""Exercise the real server and release switch without a systemd unit or personal data."""
import os
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from unittest.mock import patch

import activate as deploy


def rehearse(root, old, new):
    deploy.ROOT = root
    deploy.CURRENT = root / "current"
    deploy.CURRENT.symlink_to(old)
    db = str(root / "library.db")
    token = secrets.token_hex(24)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = dict(PATH=os.environ["PATH"], HOST="127.0.0.1", PORT=str(port), REFRESH_MINUTES="0",
               PRUZE_DB=db, FEEDLY_DB=db, PRUZE_TOKEN=token, FEEDLY_TOKEN=token,
               FEEDLY_IMPORT_OPML=str(Path("fixtures/library.xml").resolve()))
    process = None

    def stop():
        if process:
            process.terminate()
            process.wait(timeout=10)

    def service(action, *args):
        nonlocal process
        if action == "show":
            return process.pid
        deploy.require(action == "restart", "Unexpected service action")
        stop()
        process = subprocess.Popen(["node", "dist/server.js"], cwd=deploy.CURRENT, env=env)

    try:
        service("restart")
        for attempt in range(50):
            try:
                ids = deploy.probe(port, token, deploy.revision(old))
                break
            except OSError:
                if attempt == 49:
                    raise
                time.sleep(0.1)
        deploy.require(len(ids) == 2, "Synthetic import failed")
        del env["FEEDLY_IMPORT_OPML"]
        with patch.object(deploy, "systemctl", service):
            deploy.activate(new.name)
            deploy.activate(old.name)
            real_probe = deploy.probe

            def missing_subscriptions(*args):
                result = real_probe(*args)
                return set() if deploy.CURRENT.resolve() == new else result

            with patch.object(deploy, "probe", missing_subscriptions):
                try:
                    deploy.activate(new.name)
                except RuntimeError as error:
                    if str(error) != "Subscription IDs changed":
                        raise
                else:
                    raise RuntimeError("Expected verification failure")
            deploy.require(deploy.CURRENT.resolve() == old and deploy.probe(port, token, deploy.revision(old)) == ids,
                           "Rollback failed")

            def disconnect(*args):
                if deploy.CURRENT.resolve() == new:
                    os.kill(os.getpid(), signal.SIGHUP)
                return real_probe(*args)

            with patch.object(deploy, "probe", disconnect):
                try:
                    deploy.activate(new.name)
                except KeyboardInterrupt as error:
                    deploy.require(str(error) == "Activation interrupted", "Unexpected interruption")
                else:
                    raise RuntimeError("Expected a hangup")
            deploy.require(deploy.CURRENT.resolve() == old and deploy.probe(port, token, deploy.revision(old)) == ids,
                           "Hangup rollback failed")
    finally:
        stop()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        # Keep both releases isolated from the real service and its data.
        (root / "releases").mkdir()
        copies = []
        for index, arg in enumerate(sys.argv[1:]):
            source = Path(arg).resolve()
            target = root / "releases" / deploy.revision(source)[:7 if index == 0 else 40]
            target.mkdir()
            for name in ("node_modules", "dist", "build-meta.json", "index.html", "styles.css", "package.json"):
                (target / name).symlink_to(source / name)
            copies.append(target)
        rehearse(root, *copies)
