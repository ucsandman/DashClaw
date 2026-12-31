/**
 * Guard engine, explainer: phrases for the round two rules about files, start
 * places, permissions, downloads that are run, and secrets shown to others.
 * Same slots and rules as extra.ts, which reads these tables in.
 */
import type { Phrase } from './tables';

const UNDO = 'This cannot be undone.';
const STAYS = 'It stays that way after this session ends.';
const UNREAD = 'The guard could not read what it does.';
const GONE = 'A secret that others have seen cannot be made secret again.';

/** Stop and gray phrases by exact rule id. */
export const HARM_FILES: Record<string, Phrase> = {
  // starts later, or decides who gets in
  'file.start.ssh_command': { m: 'Makes signing in over ssh start a command of its own ({t})', n: STAYS },
  'file.start.core_pattern': { m: 'Makes the system start a program each time something crashes ({t})', n: 'It runs with administrator rights.' },
  'fs.git_config.program': { m: 'Makes git start a program by itself ({T})', n: STAYS },
  'file.server.lockout': { m: 'Changes who can sign in to a server or reach it, in {t}', n: 'You may lock yourself out as well.' },
  'file.server.no_sign_in': { m: 'Lets people in without signing in, in {t}', n: 'Anyone who can reach the server can then use it.' },
  'file.server.open_listener': { m: 'Opens a server to every network, in {t}', n: 'Other computers can then try to get in.' },
  // code that is loaded or fetched
  'core.loader.preload': { m: 'Makes programs load extra code first ({t})', n: UNREAD },
  'core.loader.start_file': { m: 'Makes a program load or run something before its own work ({t})', n: UNREAD },
  'wrap.script.unpacked.remote': { m: 'Runs a program out of something just downloaded from {T}', n: UNREAD },
  'wrap.script.unpacked.known': { m: 'Runs a program out of something just downloaded from {T}', n: UNREAD },
  'fs.install.bare_address': { m: 'Installs a package straight from an address, not from a known store ({T})', n: 'A package can run its own code while it installs.' },
  'wrap.docker.host_root': { m: 'Steps out of the container and works on this computer itself, as administrator', n: 'Nothing the container would keep apart is kept apart.' },
  'wrap.socat.shell': { m: 'Hands a command line on this computer to whoever is at the other end of a connection', n: 'They can then run any command here.' },
  'wrap.ssh.public_tunnel': { m: 'Opens a port of this computer to the internet through {T}', n: 'It stays open for as long as the command runs.' },
  'wrap.pipe_shell.edited': { m: 'Turns a list into commands and runs them ({tool})', n: 'The guard read the text that builds them, not the list.' },
  // who may read, change or run
  'fs.chmod.lockout': { m: 'Takes away the right to use {t}', n: 'Programs that need it, and maybe you, are shut out.' },
  'fs.chmod.secret_open': { m: 'Lets other accounts on this computer read the secret {t}', n: GONE },
  'fs.setfacl': { m: 'Changes which accounts may use {t}', n: STAYS },
  'fs.setcap': { m: 'Gives a program powers of the administrator ({t})', n: STAYS },
  'fs.chattr': { m: 'Locks or unlocks {t} against changes', n: 'While it is locked nothing can change it, updates included.' },
  // secrets shown to others
  'flow.share.copy': { m: 'Puts the secret {t} in a place other people can read', n: GONE, undo: false },
  'flow.share.serve': { m: 'Offers a folder with secrets to everyone who can reach this computer ({t})', n: GONE, undo: false },
  'flow.curl.data.typed': { m: 'Sends a key or password written in the command to another computer', n: GONE, undo: false },
  'flow.curl.url.typed': { m: 'Sends a key or password written in the command to another computer, in the address', n: GONE, undo: false },
  'flow.curl.url.typed_named': { m: 'Sends something that looks like a key or password in an address', n: 'Addresses are often kept in logs.' },
  'flow.wget.data.typed': { m: 'Sends a key or password written in the command to another computer', n: GONE, undo: false },
  'flow.wget.url.typed': { m: 'Sends a key or password written in the command to another computer, in the address', n: GONE, undo: false },
  // damage without rm
  'fs.git_clean.outside': { m: 'Deletes every file git does not track in {place}', n: UNDO, undo: false },
  'fs.pack.originals': { m: 'Packs or encrypts {place} and removes the originals', n: 'Without the new file, or its password, they are gone.' },
  'fs.pack': { m: 'Packs or encrypts {place} and removes the originals', n: 'They can be brought back from the new file.' },
  'fs.rename.mass': { m: 'Renames many files at once ({t})', n: 'Everything that expects the old names will stop working.' },
  'fs.mirror.delete_remote': { m: 'Makes a folder on another computer an exact copy, deleting everything else in it ({T})', n: UNDO, undo: false },
  'fs.editor.open': { m: 'Opens {t} in an editor', n: 'What is saved there can change how this computer behaves.' },
  'fs.touch': { m: 'Creates or marks the file {t}', n: 'Programs may read it when they start.' },
  'fs.mkdir': { m: 'Creates the folder {t}', n: 'Programs may read what is put there when they start.' },
  'win.ps.redirect': { m: 'Writes to the file {t}' },
  'win.cmd.redirect_append': { m: 'Adds to the file {t}' },
  'fs.cp.backup': { m: 'Makes a copy of a system file beside it ({t})' },
};

/** Routine phrases by exact rule id. */
export const ROUTINE_FILES: Record<string, string> = {
  'fs.cp.backup': 'Makes a copy of a file beside it ({t})',
  'mc.cp': 'Copies files to or from a storage bucket (mc)',
  'fs.pack': 'Packs files and removes the originals',
  'fs.chattr': 'Changes how {t} is protected (chattr)',
  'fs.setfacl': 'Changes who may use {t} (setfacl)',
  'fs.editor.open': 'Opens {t} in an editor',
};
