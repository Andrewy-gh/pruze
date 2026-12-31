"""Switch an existing loopback systemd reader between compatible releases."""
import fcntl
import json
import os
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
from http.client import HTTPConnection
from pathlib import Path

ROOT = Path.home() / ".local/share/pruze"
CURRENT = ROOT / "current"
UNIT = "feedly.service"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def systemctl(*args):
    return subprocess.check_output(["systemctl", "--user", *args, UNIT], text=True).strip()


def environment():
    pid = int(systemctl("show", "-p", "MainPID", "--value"))
    proc = Path("/proc") / str(pid)
    require((proc / "cwd").samefile(CURRENT), "Unexpected service directory")
    env = dict(pair.split("=", 1) for pair in (proc / "environ").read_text().split("\0") if "=" in pair)
    require(env.get("HOST") == "127.0.0.1", "Expected loopback service")
    db = Path(env.get("PRUZE_DB") or env["FEEDLY_DB"])
    require(db.is_absolute() and db.is_file(), "Missing persistent database")
    require(any(os.readlink(fd) == str(db) for fd in (proc / "fd").iterdir() if fd.is_symlink()),
            "Service does not have the expected database open")
    token = env.get("PRUZE_TOKEN") or env["FEEDLY_TOKEN"]
    require(token, "Missing reader token")
    return db, int(env["PORT"]), token


def probe(port, token, commit):
    def get(path, authorized=True):
        connection = HTTPConnection("127.0.0.1", port, timeout=4)
        try:
            headers = {"Authorization": "Bearer " + token} if authorized else {}
            connection.request("GET", path, headers=headers)
            response = connection.getresponse()
            require(response.status == (200 if authorized else 401), "Unexpected status for " + path)
            return response.read()
        finally:
            connection.close()

    get("/api/subscriptions", False)
    require(json.loads(get("/api/version"))["commit"] == commit, "Wrong revision")
    require(b"<html" in get("/") and get("/app.js"), "Missing reader assets")
    return {s["id"] for s in json.loads(get("/api/subscriptions"))["subscriptions"]}


def revision(directory):
    return json.loads((directory / "build-meta.json").read_text())["commit"]


def switch(directory, expected, config, subscriptions):
    with tempfile.TemporaryDirectory(dir=ROOT) as tmp:
        link = Path(tmp) / "current"
        link.symlink_to(directory)
        link.replace(CURRENT)
    systemctl("restart")
    for attempt in range(30):
        try:
            require(environment() == config, "Database or connection settings changed")
            require(probe(*config[1:], expected) == subscriptions, "Subscription IDs changed")
            return
        except (OSError, RuntimeError):
            if attempt == 29:
                raise
            time.sleep(0.5)


def activate(name):
    require(CURRENT.is_symlink(), "Expected an existing release symlink")
    previous = CURRENT.resolve(strict=True)
    target = (ROOT / "releases" / name).resolve(strict=True)
    require(target.parent == ROOT / "releases" and target.name == name, "Invalid release")
    require(target != previous and (target / "dist/server.js").is_file(), "Invalid switch")
    old, new = revision(previous), revision(target)
    require(len(name) >= 7 and new.startswith(name), "Revision mismatch")
    config = environment()
    subscriptions = probe(*config[1:], old)
    backups = ROOT / "backups"
    backups.mkdir(mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=backups, suffix=".db", delete=False) as backup:
        source = sqlite3.connect(config[0].as_uri() + "?mode=ro", uri=True)
        dest = sqlite3.connect(backup.name)
        try:
            source.backup(dest)
            require(dest.execute("PRAGMA quick_check").fetchall() == [("ok",)], "Backup failed")
        finally:
            dest.close()
            source.close()
        print("Backup", Path(backup.name).name, "previous release", previous.name, flush=True)
    # An SSH hangup must not strand a half-verified release. Keep recovery
    # independent of the terminal, including when stderr is disconnected.
    def interrupted(signum, frame):
        raise KeyboardInterrupt("Activation interrupted")

    signals = (signal.SIGHUP, signal.SIGTERM, signal.SIGINT)
    handlers = {sig: signal.getsignal(sig) for sig in signals}
    try:
        for sig in signals:
            signal.signal(sig, interrupted)
        try:
            switch(target, new, config, subscriptions)
        except BaseException:
            for sig in signals:
                signal.signal(sig, signal.SIG_IGN)
            switch(previous, old, config, subscriptions)
            print("Restored and verified", old, file=sys.stderr)
            raise
    finally:
        for sig, handler in handlers.items():
            signal.signal(sig, handler)
    print("Verified reader", new)


if __name__ == "__main__":
    os.umask(0o077)
    with (ROOT / ".deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        activate(sys.argv[1])
