"""Offline Workbench state import and snapshot export. Keep the source intact."""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import tempfile

BOARD = "kanban/tasks.json"
TEXT = ("sidebar-view", "sidebar-agent-sort")
PATTERNS = (
    "kanban/**/*.json", "servers/*.json", "confirmations/*/board.json",
    "sidebar-pin-orders/*.json", "sidebar-expansion/*.json", "manager/state.json", "auto-split/*/state.json",
    "direction-reports/*.json", "executor-activity/*.closed.json",
    "executor-sessions/*/*.json", "agent-rules/**/*.json", "agent-switch/*/*.json",
    "directions/*/launch-profile.json", "directions/*/native-antigravity-owner.json",
    "directions/*-executor-close-guard.json", "codex-menu-fast.json", "codex-menu-permission.json", "agent-permission.json", "agent-cli-permissions.json", "dispatch-models.json",
    "last-agent-launch.json", "last-direction-launch.json", "last-executor-launch.json",
    "direction-history-*.json", "agy-message-queue-*/*.json", "trae-queue-receipts/*.json", "prompt-receipts/*.json",
    "agy-live/question-attempts/*.json",
)
WEB = ("agent-goals", "agent-organization", "agent-topics", "agent-handoffs",
       "app-branding", "direction-dismissals", "direction-hosts", "direction-roster",
       "executor-auto-close", "favorites", "pinned-agent-orders", "pinned-session-orders")
SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
CREATE TABLE documents(path TEXT PRIMARY KEY,body TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1);
CREATE TABLE cards(id INTEGER PRIMARY KEY,body TEXT NOT NULL CHECK (json_valid(body) AND id=json_extract(body,'$.id')));
PRAGMA user_version=1;
"""

def files(root, web):
    patterns = list(TEXT) + list(PATTERNS) + [f"{w}/{name}.json" for w in web for name in WEB]
    for pattern in patterns:
        for src in root.glob(pattern):
            if src.is_symlink() or src.resolve() != src or not src.is_file():
                raise ValueError(f"invalid state path: {src}")
            yield src.relative_to(root).as_posix(), src

def encode(obj):
    return json.dumps(obj,ensure_ascii=False,separators=(",",":"),allow_nan=False)

def snapshot(db):
    if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
        raise ValueError("database integrity")
    result = dict(db.execute("SELECT path,body FROM documents"))
    if BOARD in result:
        board = json.loads(result[BOARD])
        board["tasks"] = {str(i):json.loads(row) for i,row in db.execute("SELECT id,body FROM cards")}
        result[BOARD] = encode(board)
    return result

def security_files(root):
    import re
    for pattern in ('passkeys.json', 'connector.json', 'browser-sessions-*.json',
                    'web-push-*.json', 'nodes/*.json', 'node-connections/*.json', 'invites/*.json'):
        for path in root.glob(pattern):
            info = path.lstat()
            if (path.resolve() != path or not path.is_file() or info.st_uid != os.getuid()
                    or info.st_mode & 0o077 or info.st_nlink != 1):
                raise ValueError("unsafe security record")
            if pattern.endswith('-*.json') and not re.search(r'-[a-f0-9]{64}\.json$', path.name):
                raise ValueError("unsupported security record")
            yield path.relative_to(root).as_posix(), path

def prepare(root, web, security=False):
    dest = Path(tempfile.mkdtemp(prefix='.sqlite-stage-',dir=root))
    filename = 'security.sqlite' if security else 'state.sqlite'
    db = sqlite3.connect(dest/filename)
    db.executescript(SCHEMA)
    if security:
        db.executescript("DROP TABLE cards; PRAGMA application_id=1463964483; PRAGMA secure_delete=ON;")
    original = {}
    with db:
        for key,path in (security_files(root) if security else files(root,web)):
            text = path.read_text()
            original[key] = text
            if key not in TEXT:
                obj = json.loads(text)
                if key == BOARD:
                    if obj.get('schema') != 'peer-v2' or not isinstance(obj.get('reviews'), list):
                        raise ValueError('expected a peer-v2 board')
                    db.executemany("INSERT INTO cards VALUES(?,?)",
                                   ((int(k),encode(v)) for k,v in obj.pop("tasks").items()))
                    text = encode(obj)
            db.execute("INSERT INTO documents(path,body) VALUES (?,?)",(key,text))
    restored = snapshot(db)
    if restored.keys()!=original.keys():
        raise ValueError("source inventory mismatch")
    for k,body in original.items():
        if restored[k]!=body and (k in TEXT or json.loads(restored[k])!=json.loads(body)):
            raise ValueError(f"roundtrip failed: {k}")
    db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    db.close()
    print("verified",len(original),"documents",len(json.loads(restored.get(BOARD,"{}")).get("tasks",{})),"cards")
    return dest

def export(root,dest,security=False):
    dest.mkdir(mode=0o700)
    name = 'security-v1/security.sqlite' if security else 'sqlite-v1/state.sqlite'
    db=sqlite3.connect((root/name).as_uri()+'?mode=ro',uri=True)
    db.execute("BEGIN")
    rows=snapshot(db)
    db.close()
    for key,body in rows.items():
        out=dest/key
        if not out.resolve().is_relative_to(dest.resolve()):
            raise ValueError("invalid key")
        out.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        with out.open('x') as f:
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
    print("exported",len(rows),"documents")

if __name__=='__main__':
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root",type=Path)
    parser.add_argument("--web",nargs="+",default=["web","web-preview"])
    parser.add_argument("--export",type=Path)
    parser.add_argument("--security", action="store_true", help="Use one private Web directory and its separate security DB")
    args=parser.parse_args()
    root=args.root.resolve()
    active = root/('security-v1' if args.security else 'sqlite-v1')
    if args.security and (root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077):
        raise SystemExit('Web directory must be private')
    if args.export:
        export(root,args.export,args.security)
    else:
        if active.exists() or (args.security and (root/'.security-required').exists()):
            raise SystemExit("database already active")
        prepare(root,args.web,args.security).rename(active)
        if args.security:
            (root/'.security-required').touch(mode=0o600,exist_ok=False)
        fd = os.open(root, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
