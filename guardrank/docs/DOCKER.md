# Running in a container

**Status: this image has not been built or tested yet.** No Docker daemon was available when it was
written. Treat the commands below as untested until someone reports a successful build and `doctor` run.

The image in `guardrank/Dockerfile` holds Python 3.12, Node 22, git, openssl, util-linux and the tools the
cases call. It copies the `guardrank/` and `hooks/` folders and nothing else.

Build from the repository root:

```bash
docker build -f guardrank/Dockerfile -t guardrank .
```

Run it with `--privileged`, which the throwaway machine needs to create namespaces inside a container:

```bash
docker run --rm --privileged guardrank doctor
docker run --rm --privileged guardrank run cc-safety-net --no-write
```

To keep a result file, mount a folder and name it with `--out`:

```bash
mkdir -p out
docker run --rm --privileged -v "$PWD/out:/out" guardrank run regex-denylist --out /out/regex-denylist.json
```

From PowerShell on Windows, through WSL:

```powershell
wsl -- bash -lc "cd ~/DashClaw && docker run --rm --privileged guardrank doctor"
```

## Limits

* `--privileged` gives the container wide powers over the host, and an adapter runs code with network
  access. Use a disposable machine for adapters you have not read. See [METHOD.md](METHOD.md).
* The DashClaw rows do not run in this image. They need the whole product repository and its
  dependencies. Run those from a clone as described in [RUNNING.md](RUNNING.md).
* The sandbox uses the image's system tools, so a result from the image can differ from one made on your own
  machine if a case depends on a tool version.
