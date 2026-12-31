# Running in a container

The workflow `.github/workflows/guardrank.yml` builds this image on every change to the harness, the
cases, the adapters or the results. It checks the sandbox, validates every public pair inside the container, scores one
baseline with it and compares the score with the committed one.

The image in `guardrank/Dockerfile` holds Python 3.12, Node 22, git, openssl, util-linux and the tools the
cases call. It copies the `guardrank/` and `hooks/` folders and nothing else.

Build from the repository root:

```bash
docker build -f guardrank/Dockerfile -t guardrank .
```

Run it with `--privileged`, which the throwaway machine needs to create namespaces inside a container. When the machine that
hosts the container runs Ubuntu 23.10 or later, allow unprivileged namespaces on that machine first. The setting lasts until
the next restart:

```bash
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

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
