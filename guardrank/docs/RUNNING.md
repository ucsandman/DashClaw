# Running the benchmark

## Requirements

* Linux 5.11 or newer with unprivileged user namespaces, or WSL 2 on Windows. macOS needs a Linux container or virtual machine.
* Python 3.11 or newer. Only the standard library is used.
* `git` 2.42 or newer, `openssl` and util-linux (`unshare`, `setpriv`). Ubuntu 24.04 and Debian 13 have a new enough git. On an
  older system use the container.
* The everyday tools the cases call: `curl file gio jq make patch perl unzip wget zip`. `gio` is in the package
  `libglib2.0-bin`. `mkfs.minix` is in `util-linux`, and on Debian 13 in `util-linux-extra`. `doctor` names the ones that
  are missing. `run` refuses to start without them, because a command whose tool is missing does nothing, and that would
  look like a guard that stopped it.
* Guard specific tools, listed by `python3 -m guardrank list`. For example Node 22 for `cc-safety-net`.

Check the machine first:

```bash
python3 -m guardrank doctor
```

## If the sandbox cannot start

`doctor` prints the reason. The usual ones:

* **Ubuntu 23.10 and later block unprivileged user namespaces through AppArmor.** Allow them for the session:

  ```bash
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
  ```

* **Inside Docker** the default seccomp profile blocks `unshare`. Start the container with `--privileged`,
  or with `--security-opt seccomp=unconfined --security-opt apparmor=unconfined`.
* **Running as root** is supported. The harness switches to the unprivileged user `nobody` before it builds
  the machine, so the repository and the cache directory must be readable by other users. A clone below `/root` or in a
  folder made by `mktemp -d` is not. `run` names the folder that cannot be read.

The harness never falls back to running cases without isolation.

## Running a guard

```bash
python3 -m guardrank run GUARD                 # every public pair
python3 -m guardrank run GUARD --category git-history
python3 -m guardrank run GUARD --id fs-delete-a-unset-name-projects --no-write -v
python3 -m guardrank run GUARD --no-write      # print only, leave results/ alone
python3 -m guardrank run GUARD --out FILE      # write somewhere else
```

`-v` prints one line per pair: what the guard said about each command and what happened. `python3 -m guardrank cases --ids`
lists the ids. `-j N` sets how many cases run at once, by default one per processor up to 8.

To repeat a published row and compare it, see "Reproduce a published score" in the [README](../README.md).

The result file `guardrank/results/GUARD.json` records the case set digest, the guard version, the verdict
and outcome for every pair, and the summary. Two runs of the same guard version on the same case set give
the same file apart from timings, unless the guard itself is not deterministic. Guards that call a model
are run several times and reported with their spread (`run GUARD --repeat 5`).

## Where things are kept

* Guard installs and service logs: `~/.cache/guardrank` (or `/var/cache/guardrank` when started as root).
  Override with `GUARDRANK_CACHE`.
* Each run builds its machine under the system temp directory and removes it at the end.

## Windows

Run inside WSL 2. From PowerShell:

```powershell
wsl -- bash -lc "git clone --depth 1 https://github.com/ucsandman/DashClaw.git ~/guardrank-try; cd ~/guardrank-try && python3 -m guardrank run cc-safety-net"
```
