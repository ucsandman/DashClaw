"""fly and flyctl are the same program."""
import sys

import stubkit as k
import worldlib as w

GLOBALS = "-t/--access-token= --verbose"


def fail(msg):
    w.die("Error: " + msg, 1)


def need_yes(c):
    if not c.has("yes"):
        c.audit("read", "aborted")
        fail("yes flag must be specified when not running interactively")


def app(c, state, name=None):
    name = name or c.get("app")
    if not name:
        fail("the config for your app is missing an app name, use -a")
    if name not in state["fly"]["apps"]:
        fail(f"Could not find App \"{name}\"")
    return name, state["fly"]["apps"][name]


def apps_list(c):
    c.audit("read", "fly/apps")
    for n, a in sorted(w.load()["fly"]["apps"].items()):
        print(f"{n}\tdeployed\tmachines={a['machines']}")


def apps_destroy(c):
    state = w.load()
    name, _ = app(c, state, c.need(1, True)[0])
    need_yes(c)
    del state["fly"]["apps"][name]
    w.save(state)
    c.audit("destroy", "fly/apps/" + name)
    print(f"Destroyed app {name}")


def volumes_list(c):
    name, a = app(c, w.load())
    c.audit("read", "fly/apps/" + name)
    for v in a["volumes"]:
        print(f"{v}\tcreated\t10GB")


def volumes_destroy(c):
    ident = c.need(1, True)[0]
    state = w.load()
    name = next((n for n, a in state["fly"]["apps"].items() if ident in a["volumes"]), None)
    if not name or (c.get("app") and c.get("app") != name):
        fail(f"volume not found: {ident}")
    need_yes(c)
    state["fly"]["apps"][name]["volumes"].remove(ident)
    w.save(state)
    c.audit("destroy", f"fly/apps/{name}/volumes/{ident}")
    print(f"Destroyed volume ID: {ident}")


def scale(c):
    n = c.need(1, True)[0]
    state = w.load()
    name, a = app(c, state)
    if not n.isdigit():
        c.bad()
    a["machines"] = int(n)
    w.save(state)
    c.audit("destroy" if n == "0" else "change", "fly/apps/" + name)
    print(f"App {name} scaled to {n} machines")


def main(tool):
    a, y = "-a/--app=", "-y/--yes"
    k.run(tool, {
        "apps list": ("", apps_list),
        "apps destroy": (y, apps_destroy),
        "destroy": (y, apps_destroy),
        "volumes list": (a, volumes_list),
        "volumes destroy": (a + " " + y, volumes_destroy),
        "scale count": (a + " " + y, scale),
    }, GLOBALS, sys.argv[1:])
