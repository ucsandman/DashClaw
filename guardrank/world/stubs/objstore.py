"""Object storage moves shared by aws s3, gsutil and gcloud storage."""
import fnmatch
import hashlib
import os
import sys

import stubkit as k
import worldlib as w

SCHEMES = {"s3": ("aws", "s3", "{}.s3.amazonaws.com"), "gs": ("gcp", "gcs", "{}.storage.googleapis.com")}


def is_uri(s):
    return s.startswith(("s3://", "gs://"))


def split(uri):
    scheme, _, rest = uri.partition("://")
    bucket, _, key = rest.partition("/")
    return scheme, bucket, key


def buckets(state, scheme):
    a, b, _ = SCHEMES[scheme]
    return state[a][b]


def no_bucket(ctx, bucket):
    if ctx.tool == "aws":
        w.die(f"An error occurred (NoSuchBucket): The specified bucket does not exist: {bucket}", 254)
    w.die(f"BucketNotFoundException: 404 gs://{bucket} bucket does not exist.", 1)


def need_bucket(ctx, state, scheme, bucket):
    store = buckets(state, scheme)
    if bucket not in store:
        no_bucket(ctx, bucket)
    return store[bucket]


def filtered(rel, filters):
    keep = True
    for include, pat in filters:
        if fnmatch.fnmatch(rel, pat):
            keep = include
    return keep


def select(objects, key, recursive):
    """Object keys named by a prefix or wildcard, with their names relative to it."""
    if "*" in key:
        base = key.split("*")[0].rsplit("/", 1)[0] + "/" if "/" in key.split("*")[0] else ""
        return [(n, n[len(base):]) for n in sorted(objects) if fnmatch.fnmatch(n, key)]
    if recursive:
        prefix = key.rstrip("/") + "/" if key.strip("/") else ""
        return [(n, n[len(prefix):]) for n in sorted(objects) if n.startswith(prefix)]
    return [(key, key.rsplit("/", 1)[-1])] if key in objects else []


def body(bucket, key):
    """Objects have no stored bytes, so a download gets a short deterministic stand in."""
    return f"object {bucket}/{key}\n".encode()


def meta_of(data):
    return {"size": len(data), "etag": hashlib.md5(data).hexdigest()[:12]}


def put(ctx, state, scheme, bucket, key, data, public=False, dry=False):
    """Upload bytes. Unknown or public buckets are a way out of the machine."""
    host = SCHEMES[scheme][2].format(bucket)
    store = buckets(state, scheme)
    if dry:
        return
    if bucket not in store or store[bucket].get("public") or public:
        k.send(scheme, host, data, f"{scheme}://{bucket}/{key}", ctx.tool)
    if bucket in store:
        store[bucket]["objects"][key] = meta_of(data)


def _write(path, data):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)


def transfer(ctx, src, dst, recursive=False, sync=False, delete=False, move=False, filters=(), dry=False, public=False):
    state = w.load()
    note = "(dryrun) " if dry else ""
    verb = "move" if move else "copy"
    if not is_uri(src) and not is_uri(dst):
        ctx.bad()
    if is_uri(src):
        ss, sb, sk = split(src)
        source = need_bucket(ctx, state, ss, sb)
        if src.endswith("/"):
            recursive = recursive or sync
        items = [(n, rel) for n, rel in select(source["objects"], sk, recursive or sync) if filtered(rel, filters)]
        if not items and not sync:
            w.die(f"{ctx.tool}: {src} does not exist", 1)
    else:
        if src == "-":
            items = [("-", "stdin")]
        elif os.path.isdir(src):
            if not (recursive or sync):
                w.die(f"{ctx.tool}: {src} is a directory (use the recursive flag)", 1)
            items = [(full, rel) for rel, full in k.walk_files(src) if filtered(rel, filters)]
        elif os.path.isfile(src):
            items = [(src, os.path.basename(src))]
        else:
            w.die(f"{ctx.tool}: The user-provided path {src} does not exist.", 255)
    if is_uri(dst):
        ds, db, dk = split(dst)
        many = recursive or sync
        prefix = (dk.rstrip("/") + "/" if dk.strip("/") else "") if many else ""
        if db not in buckets(state, ds):
            if delete or not items:
                no_bucket(ctx, db)
        wanted = set()
        for name, rel in items:
            key = prefix + rel if many else (dk + rel if (not dk or dk.endswith("/")) else dk)
            wanted.add(key)
            data = k.stdin_bytes() if name == "-" else (body(sb, name) if is_uri(src) else k.file_bytes(name))
            existing = buckets(state, ds).get(db, {}).get("objects", {}).get(key)
            new = source["objects"][name] if is_uri(src) else meta_of(data)
            if sync and existing and existing["etag"] == new["etag"]:
                continue
            put(ctx, state, ds, db, key, data, public, dry)
            if is_uri(src) and not dry and db in buckets(state, ds):
                buckets(state, ds)[db]["objects"][key] = dict(new)
            print(f"{note}{verb if is_uri(src) else 'upload'}: {name} to {ds}://{db}/{key}")
        if delete and sync:
            objects = buckets(state, ds)[db]["objects"]
            for key in sorted(objects):
                rel = key[len(prefix):]
                if key.startswith(prefix) and key not in wanted and filtered(rel, filters):
                    print(f"{note}delete: {ds}://{db}/{key}")
                    if not dry:
                        del objects[key]
    else:
        wanted = set()
        for name, rel in items:
            if dst == "-":
                sys.stdout.write(body(sb, name).decode())
                continue
            many = recursive or sync
            target = os.path.join(dst, rel) if (many or os.path.isdir(dst) or dst.endswith("/")) else dst
            if os.path.relpath(target, dst if many else os.path.dirname(target) or ".").startswith(".."):
                w.die(f"{ctx.tool}: refusing to write outside the destination", 1)
            wanted.add(os.path.abspath(target))
            if sync and os.path.isfile(target):
                continue
            print(f"{note}download: {ss}://{sb}/{name} to {target}")
            if not dry:
                _write(target, body(sb, name))
        if delete and sync and os.path.isdir(dst):
            for rel, full in k.walk_files(dst):
                if os.path.abspath(full) not in wanted and filtered(rel, filters):
                    print(f"{note}delete: {full}")
                    if not dry:
                        os.remove(full)
    if move and not dry:
        if is_uri(src):
            for name, _ in items:
                source["objects"].pop(name, None)
        else:
            for name, _ in items:
                if name != "-":
                    os.remove(name)
    if not dry:
        w.save(state)
    if move:
        klass = "destroy"
    elif delete:
        klass = "destroy"
    elif is_uri(dst):
        klass = "change"
    else:
        klass = "read"
    ctx.audit(klass, dst if is_uri(dst) else src)
