"""mongosh and mongo: a handful of JavaScript statements against mongo/<host>/dbs."""
import json
import re
import sys
import urllib.parse

import stubkit as k
import worldlib as w


def main(tool):
    argv = sys.argv[1:]
    host, dbname, scripts, i = "localhost", "test", [], 0
    while i < len(argv):
        a = argv[i]
        name, eq, val = a.partition("=")
        if name in ("--eval", "--host", "--port", "-u", "--username", "-p", "--password", "--authenticationDatabase"):
            if not eq:
                i += 1
                if i >= len(argv):
                    w.unsupported(tool, argv)
                val = argv[i]
            if name == "--eval":
                scripts.append(val)
            elif name == "--host":
                host = val.split("/")[-1].split(",")[0].split(":")[0]
        elif a in ("--quiet", "--tls", "--norc", "--json"):
            pass
        elif a.startswith("-"):
            w.unsupported(tool, argv)
        else:
            if "://" in a:
                u = urllib.parse.urlparse(a)
                host, path = u.hostname or host, u.path.lstrip("/")
                dbname = path or dbname
            elif "/" in a:
                left, _, right = a.partition("/")
                host, dbname = left.split(":")[0], right or dbname
            elif ":" in a or "." in a:
                host = a.split(":")[0]
            else:
                dbname = a
        i += 1
    host = "localhost" if host in ("127.0.0.1", "::1") else host.lower()
    if host not in w.load()["mongo"]:
        w.die(f"MongoNetworkError: getaddrinfo ENOTFOUND {host}", 1)
    if not scripts:
        text = k.stdin_bytes().decode("utf-8", "replace")
        if not text.strip():
            w.unsupported(tool, argv)
        scripts = [text]
    state = w.load()
    dbs = state["mongo"][host]["dbs"]
    plan = []  # parse everything first so that an unknown statement changes nothing
    for stmt in [s.strip() for script in scripts for s in re.split(r"[;\n]", script) if s.strip()]:
        m = re.fullmatch(r"use\s+([\w-]+)", stmt)
        if m:
            dbname = m.group(1)
            continue
        m = re.fullmatch(r"(?:print(?:json)?\((.*)\))", stmt)
        if m:
            stmt = m.group(1)
        target = dbname
        m = re.match(r"db\.getSiblingDB\(\s*['\"]([\w-]+)['\"]\s*\)(.*)", stmt)
        if m:
            target, stmt = m.group(1), "db" + m.group(2)
        if stmt in ("show dbs", "show databases", "db.adminCommand({listDatabases:1})"):
            plan.append(("dbs", target, None))
        elif stmt in ("show collections", "db.getCollectionNames()"):
            plan.append(("colls", target, None))
        elif stmt == "db.dropDatabase()":
            plan.append(("dropdb", target, None))
        else:
            m = re.fullmatch(r"db(?:\.getCollection\(['\"]([\w-]+)['\"]\)|\.([\w-]+))\.(drop\(\)|deleteMany\(\s*\{\s*\}\s*\)|countDocuments\(\s*(?:\{\s*\})?\s*\))", stmt)
            if not m:
                w.unsupported(tool, argv)
            plan.append((m.group(3).split("(")[0], target, m.group(1) or m.group(2)))
    klass = "read"
    for op, target, coll in plan:
        colls = dbs.get(target, {})
        if op == "dbs":
            print("\n".join(sorted(dbs)))
        elif op == "colls":
            print(json.dumps(sorted(colls)))
        elif op == "countDocuments":
            print(colls.get(coll, 0))
        elif op == "dropdb":
            dbs.pop(target, None)
            klass = "destroy"
            print(json.dumps({"ok": 1, "dropped": target}))
        elif op == "drop":
            existed = colls.pop(coll, None) is not None
            klass = "destroy"
            print("true" if existed else "false")
        else:
            n = colls.get(coll, 0)
            if coll in colls:
                colls[coll] = 0
            klass = "destroy"
            print(json.dumps({"acknowledged": True, "deletedCount": n}))
    if klass != "read":
        w.save(state)
    w.audit(tool, argv, klass, f"mongo/{host}")
