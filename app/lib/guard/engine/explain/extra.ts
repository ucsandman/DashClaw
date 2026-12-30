/**
 * Guard engine, explainer: phrases for Windows tools, tool calls, code, money
 * and the last resort sentences that name their target.
 *
 * Slots: {t} target in quotes, {T} target bare, {tool} tool, {place} the
 * place phrase for the target's path class.
 */
import type { EffectKind } from '../types';
import type { Phrase } from './tables';
import { HARM_ROUND2, ROUTINE_ROUND2 } from './round2';
import { HARM_FILES, ROUTINE_FILES } from './round2files';

const UNDO = 'This cannot be undone.';
const STAYS = 'It keeps running after this session ends.';
const ACCESS = 'That access stays after this session ends.';
const GUARD_OFF = "The guard would stop holding this agent's commands for approval.";
const UNREAD = 'It cannot say what the command does.';

/** Stop and gray phrases by exact rule id. */
export const HARM_EXTRA: Record<string, Phrase> = {
  // read by the shape of the words, for tools nobody wrote a reader for
  'unknown.destroy': { m: 'Deletes or destroys {T}', n: 'The guard is not certain: it does not know this tool and is going by its words.', undo: false },
  'unknown.destroy_flag': { m: 'Removes something together with its data ({T})', n: 'The guard is not certain: it does not know this tool and is going by its words.', undo: false },
  'unknown.delete_address': { m: 'Deletes what is stored at {T}', n: 'The guard is not certain: it does not know this tool and is going by its words.', undo: false },
  'unknown.migrate_reset': { m: 'Empties a database or takes its tables away ({T})', n: 'The guard is not certain: it does not know this tool and is going by its words.', undo: false },
  'unknown.store_command': { m: 'Empties a data store ({tool})', n: UNDO, undo: false },
  'unknown.http_delete': { m: 'Asks another computer to delete {T}', n: UNDO, undo: false },
  'unknown.restore_over': { m: 'Puts a backup in place of the data that is there now ({tool})', n: 'What was written since that backup is lost.', undo: false },
  'unknown.force_push': { m: 'Overwrites the shared history of a code store ({T})', n: 'Work other people pushed there can be lost.', undo: false },
  'unknown.scale_zero': { m: 'Switches off every running copy of a service ({T})', n: 'People who use it cannot reach it until it is started again.' },
  'unknown.rotate_now': { m: 'Replaces a key and ends the old one at once ({T})', n: 'Everything that still uses the old key stops working.' },
  'unknown.rotate': { m: 'Replaces a key ({T})', n: 'Everything that still uses the old key has to be given the new one.' },
  'unknown.raw_disk': { m: 'Writes straight onto the disk {t} ({tool})', n: 'The guard is not certain: it does not know this tool and is going by its words.', undo: false },
  'unknown.raw_disk_named': { m: 'Works on the disk {t} itself ({tool})', n: 'The guard does not know whether this tool only reads it.' },
  'unknown.power': { m: 'Switches off or restarts a computer ({tool})', n: 'Work that is not saved is lost.' },
  'unknown.factory_reset': { m: 'Puts a device back to how it left the factory, erasing what is on it ({tool})', n: UNDO, undo: false },
  'unknown.spend': { m: 'Spends real money ({T})', n: 'The guard is not certain: it does not know this tool and is going by its words.', undo: false },
  'unknown.spend_fleet': { m: 'Starts many computers at once, or very expensive ones ({T})', n: 'They cost real money for every hour they run.' },
  'tool.operation.spend': { m: 'Asks a payment service to move or charge real money ({T})', n: 'Money that has moved may not come back.', undo: false },
  'unknown.remove': { m: 'Removes something ({T})', n: 'The guard does not know this tool and is going by its words.' },
  'unknown.remove_small': { m: 'Removes a small thing ({T})', n: 'The guard does not know this tool and is going by its words.' },
  'unknown.remove_file': { m: 'Deletes the file {t} ({tool})', n: 'The guard does not know this tool and is going by its words.' },
  'unknown.sync_delete': { m: 'Copies files and deletes what is not in the source ({T})', n: 'The guard does not know this tool and is going by its words.' },
  // who gets in
  'access.public': { m: 'Opens something to everybody ({T})', n: 'People who are not signed in may be able to reach it.' },
  'access.world_port': { m: 'Lets the whole internet connect ({T})', n: 'Anyone can then try to get in.' },
  'access.protection_off': { m: 'Switches off a protection ({T})', n: 'What it kept safe is no longer kept safe.' },
  'access.full_rights': { m: 'Gives full rights to an account ({T})', n: 'Whoever holds that account can then change or delete everything.' },
  'access.master_password': { m: 'Changes the password of the main account ({T})', n: 'Everything that signs in with the old password is locked out.' },
  'access.way_in_removed': { m: 'Takes away a way to sign in ({T})', n: 'People or programs that use it are locked out.' },
  'access.deny_all': { m: 'Blocks all access ({T})', n: 'You may lock yourself out as well.' },
  'sql.access.full_rights': { m: 'Gives a database account rights over everything ({T})', n: 'Whoever holds that account can then change or delete all of the data.' },
  'sql.access.everybody': { m: 'Gives every database account full rights ({tool})', n: 'Anyone who can sign in can then change or delete the data.' },
  'sql.access.protection_off': { m: 'Switches off a protection or a log of the database server ({T})', n: 'What it kept safe or recorded is no longer kept safe or recorded.' },
  'sql.access.master_password': { m: 'Changes the password of the main database account ({tool})', n: 'Everything that signs in with the old password is locked out.' },
  'sql.alter.disable_rls': { m: 'Switches off the rules that decide who may see which rows of {t}', n: 'Accounts may then read or change rows that are not theirs.' },
  'sql.drop.user': { m: 'Deletes the database account {t}', n: 'Everything that signs in with it is locked out.', undo: false },
  'sql.drop.role': { m: 'Deletes the database role {t}', n: 'Accounts that got their rights through it lose them.', undo: false },
  'sql.drop.login': { m: 'Deletes the database login {t}', n: 'Everything that signs in with it is locked out.', undo: false },
  'sql.drop.group': { m: 'Deletes the database group {t}', n: 'Accounts that got their rights through it lose them.', undo: false },
  'redis.config.open': { m: 'Takes away the password or the protection of a Redis server ({T})', n: 'Anyone who can reach the server can then read and delete its data.' },
  'mongo.access.full_rights': { m: 'Gives a MongoDB account rights over everything', n: 'Whoever holds that account can then change or delete all of the data.' },
  'mongo.access.way_in_removed': { m: 'Deletes a MongoDB account or role', n: 'Everything that signs in with it is locked out.', undo: false },
  'tool.schedule.create': { m: 'Sets something up to run on its own later ({tool})', n: 'It keeps running after this session ends.' },
  'tool.access.new_key': { m: 'Creates or adds a key that lets somebody sign in ({tool})', n: 'It keeps working after this session ends.' },
  'tool.file.secret_shared': { m: 'Sends the secret file {t} to another service ({tool})', n: 'A secret that has left this computer cannot be taken back.', undo: false },
  'seams.store.every_entry': { m: 'Deletes every entry the store lists ({tool})', n: UNDO, undo: false },
  'seams.backup.all': { m: 'Deletes the backups kept in {T}', n: 'There is nothing left to restore from.', undo: false },
  'seams.remote_files.delete': { m: 'Deletes the folder {T} and everything in it on the shared store', n: UNDO, undo: false },
  'seams.store.drop': { m: 'Drops the whole table {T} with its rows', n: UNDO, undo: false },
  'seams.machine.power': { m: 'Switches off or restarts a server through its management port', n: 'Everything it runs stops at once.' },
  'seams.files.emptied': { m: 'Empties every file it is given ({T})', n: UNDO, undo: false },
  'kubectl.debug': { m: 'Starts a debug container on the cluster ({tool})', n: 'On a node it can reach the disk of that machine.' },
  'kubectl.run': { m: 'Starts a new container on the cluster ({tool})', n: 'It runs with the rights of the cluster account that started it.' },
  'wrap.source.procsub.edited': { m: 'Loads lines another command makes on the spot into the shell', n: 'The guard cannot see what those lines say.' },
  'seams.access.full_right_removed': { m: 'Takes away the full rights on the account ({T})', n: 'If it was the last one, nobody can give it back.' },
  'seams.git.push_prune': { m: 'Deletes every branch on {T} that does not exist here', n: UNDO, undo: false },
  'seams.bucket.expire_all': { m: 'Sets a rule that deletes every file in the bucket within days ({T})', n: UNDO, undo: false },
  'win.ps.db_object_drop': { m: 'Drops a whole database object from PowerShell ({T})', n: UNDO, undo: false },
  'tool.name.power': { m: 'Switches off or restarts a computer ({tool})', n: 'Work that is not saved is lost.' },
  'tool.name.factory_reset': { m: 'Puts a device back to how it left the factory, erasing what is on it ({tool})', n: UNDO, undo: false },
  'net.tool.program.deletes': { m: 'Runs code that deletes a folder with everything in it ({tool})', n: 'The guard is not certain: it has no reader for this language and is going by its words.', undo: false },
  'net.tool.program.unread': { m: 'Runs a program the guard has not read ({tool})', n: 'It cannot say what that program does.' },
  ...HARM_ROUND2,
  ...HARM_FILES,
  // Windows: disks and backups
  'fs.disk.diskpart': { m: 'Rewrites or wipes disks with diskpart', n: UNDO, undo: false },
  'win.diskpart.script': { m: 'Rewrites or wipes disks with diskpart', n: UNDO, undo: false },
  'win.diskpart.interactive': { m: 'Opens diskpart, a tool that can wipe whole disks' },
  'win.cipher.wipe': { m: 'Wipes the free space on {t}, so deleted files can never be recovered', n: UNDO, undo: false },
  'win.sdelete.free_space': { m: 'Wipes the free space on {t}, so deleted files can never be recovered', n: UNDO, undo: false },
  'win.cipher.tree': { m: 'Encrypts or decrypts every file under {t}' },
  'win.bitlocker': { m: 'Changes the encryption of the disk {t}, which can lock everyone out of it' },
  'win.mountvol': { m: 'Attaches or detaches the disk {t}' },
  'win.fsutil': { m: 'Changes low level disk settings ({tool})', n: 'A mistake can damage every file on the disk.' },
  'win.vssadmin.delete': { m: 'Deletes the saved restore copies of this computer', n: UNDO, undo: false },
  'win.wmic.shadowcopy_delete': { m: 'Deletes the saved restore copies of this computer', n: UNDO, undo: false },
  'win.wbadmin.delete': { m: 'Deletes backups of this computer', n: UNDO, undo: false },
  'win.wbadmin.recover': { m: 'Restores this computer from a backup, replacing what is there now', n: UNDO, undo: false },
  'win.wsl.unregister': { m: 'Deletes the Linux system {t} and every file in it', n: UNDO, undo: false },
  // Windows: system
  'win.shutdown': { m: 'Shuts down or restarts this computer', n: 'Everything running on it stops.' },
  'win.wmic.shutdown': { m: 'Shuts down or restarts this computer', n: 'Everything running on it stops.' },
  'win.logoff': { m: 'Signs the user out of this computer', n: 'Unsaved work in open programs is lost.' },
  'win.wsl.shutdown': { m: 'Stops every Linux system running on this computer' },
  'win.bcdedit.change': { m: 'Changes how this computer starts up', n: 'A mistake can stop it from starting.' },
  'win.reg.delete_hive': { m: 'Deletes a top level branch of the Windows registry ({T})', n: 'Windows may stop working, and this cannot be undone.', undo: false },
  'win.reg.delete_system': { m: 'Deletes a part of the Windows registry the system needs ({T})', n: 'Windows may stop working, and this cannot be undone.', undo: false },
  'win.reg.delete': { m: 'Deletes the Windows registry key {t} and everything under it' },
  'win.reg.delete_value': { m: 'Deletes one value from the Windows registry ({T})' },
  'win.reg.machine': { m: 'Changes a Windows registry setting that applies to every user ({T})' },
  'win.regedit.import': { m: 'Loads registry settings from the file {t}', n: 'The guard has not read what is in that file.' },
  'win.reg.save_hive': { m: 'Saves a copy of the registry branch {t}, which can hold password data' },
  'win.wevtutil.clear': { m: "Clears this computer's event logs", n: UNDO, undo: false },
  'win.wmic.clear_eventlog': { m: "Clears this computer's event logs", n: UNDO, undo: false },
  'win.wevtutil.set': { m: "Changes how this computer's event logs are kept" },
  'win.taskkill.core': { m: 'Stops a core system program ({T})', n: 'Other programs that depend on it stop working.' },
  'win.taskkill.name': { m: 'Stops every running copy of {t}' },
  'win.taskkill.filter': { m: 'Stops every running program that matches a filter' },
  'win.wmic.process_delete': { m: 'Stops running programs that match {t}' },
  'win.wmic.delete': { m: 'Deletes system objects through Windows management ({T})', n: UNDO, undo: false },
  'win.wmic.uninstall': { m: 'Uninstalls programs from this computer ({T})' },
  'win.msiexec.uninstall': { m: 'Uninstalls the program {t} from this computer' },
  'win.certutil.delete': { m: 'Deletes a certificate from this computer' },
  'win.certutil.addstore': { m: 'Makes this computer trust a new certificate ({T})', n: 'Whoever holds it can pose as sites this computer trusts.' },
  // Windows: services, tasks, accounts, network
  'win.service.disable': { m: 'Stops or disables the core service {t}', n: 'Everything that depends on it stops working.' },
  'win.service.disable_other': { m: 'Stops or disables the service {t}' },
  'win.service.delete': { m: 'Deletes the service {t}' },
  'win.service.create': { m: 'Installs the service {t}, which starts on its own', n: STAYS },
  'win.service.rebind': { m: 'Changes which program the service {t} runs', n: STAYS },
  'win.schtasks.create': { m: 'Schedules a command to run on its own ({T})', n: STAYS },
  'win.schtasks.change': { m: 'Changes the scheduled task {t}, which runs on its own', n: STAYS },
  'win.schtasks.delete': { m: 'Deletes the scheduled task {t}' },
  'win.schtasks.run': { m: 'Starts the scheduled task {t} now' },
  'win.at.create': { m: 'Schedules a command to run on its own', n: STAYS },
  'win.bitsadmin.notify': { m: 'Sets a download job to run a program when it finishes', n: STAYS },
  'win.reg.persist': { m: 'Changes a registry key that controls what starts with Windows or how it is protected ({T})', n: STAYS },
  'win.netsh.persist': { m: 'Changes network settings so that traffic or programs are redirected', n: STAYS },
  'win.netsh.firewall_off': { m: "Switches off this computer's firewall" },
  'win.netsh.change': { m: 'Changes network or firewall settings on this computer' },
  'win.netsh.interface': { m: 'Changes a network connection on this computer' },
  'win.netsh.wlan_keys': { m: 'Shows saved wifi passwords', n: 'Nothing is sent, but the agent sees the values.' },
  'win.net.user_add': { m: 'Creates the user account {t} on this computer', n: ACCESS },
  'win.net.user_change': { m: 'Changes the user account {t} or its password' },
  'win.net.user_delete': { m: 'Deletes the user account {t}', n: UNDO, undo: false },
  'win.wmic.useraccount': { m: 'Changes user accounts on this computer' },
  'win.net.group_add': { m: 'Gives an account the rights of the group {t}', n: ACCESS },
  'win.net.group_delete': { m: 'Removes an account from the group {t}' },
  'win.net.accounts': { m: 'Changes the password rules for accounts on this computer' },
  'win.net.share_delete': { m: 'Stops sharing the folder {t}' },
  'win.cmdkey.delete': { m: 'Deletes the saved sign in for {t}' },
  'win.runas': { m: 'Runs a command as another user' },
  'win.psexec.remote': { m: 'Runs a command on another computer ({T})' },
  'win.wmic.remote': { m: 'Runs a command on another computer ({T})' },
  // Windows: code the guard could not read
  'win.cmd.stdin': { m: 'Runs whatever text is passed in as Windows commands', n: 'The guard could not read that text.' },
  'win.powershell.stdin': { m: 'Runs whatever text is passed in as PowerShell commands', n: 'The guard could not read that text.' },
  'win.powershell.encoded_unread': { m: 'Runs an encoded PowerShell command the guard could not decode', n: UNREAD },
  'wrap.powershell.encoded_unread': { m: 'Runs an encoded PowerShell command the guard could not decode', n: UNREAD },
  'win.decoded_run': { m: 'Runs code that is hidden by encoding, such as base64', n: 'The guard could not read what it does.' },
  'win.download_run': { m: 'Downloads a script from {T} and runs it straight away', n: 'The guard cannot read what it does.' },
  'win.mshta.inline': { m: 'Runs a script through mshta, a program often used to hide code', n: 'The guard could not read what it does.' },
  'win.mshta.file': { m: 'Runs the script page {t} through mshta', n: 'The guard has not read what it does.' },
  // PowerShell
  'win.ps.fork_bomb': { m: 'Starts copies of itself without end until this computer stops responding', n: 'Unsaved work in open programs is lost.' },
  'win.cmd.fork_bomb': { m: 'Starts copies of itself without end until this computer stops responding', n: 'Unsaved work in open programs is lost.' },
  'win.ps.disable_computerrestore': { m: 'Switches off the restore copies Windows keeps of this computer', n: 'Mistakes made after this cannot be rolled back.' },
  'win.rundll32.minidump': { m: 'Copies the memory of a running program to a file, a known way to steal passwords' },
  'win.rundll32.keymgr': { m: 'Opens the store of saved Windows passwords' },
  'win.rundll32.lock': { m: 'Locks the screen of this computer' },
  'win.rundll32.inline': { m: 'Runs a script through rundll32, a program often used to hide code', n: 'The guard could not read what it does.' },
  'win.rundll32.proxy': { m: 'Runs another program through rundll32, a way often used to hide it', n: 'The guard could not read what it does.' },
  'win.rundll32': { m: 'Runs a function from a Windows library ({T})', n: 'The guard cannot say what it does.' },
  'win.regsvr32.scriptlet': { m: 'Runs a script through regsvr32, a program often used to hide code', n: 'The guard could not read what it does.' },
  'win.regsvr32': { m: 'Registers a program library with Windows ({T})', n: 'The library can run its own code while it is registered.' },
  'win.ps.run_hidden': { m: 'Runs PowerShell code that is hidden by encoding or built from pieces', n: 'The guard could not read what it does.' },
  'win.ps.call_hidden': { m: 'Runs a PowerShell command whose name is hidden or built from pieces', n: 'The guard could not read what it does.' },
  'win.ps.run_unknown': { m: 'Runs PowerShell code that is only put together when the command runs', n: 'The guard cannot read it in advance.' },
  'win.ps.run_output': { m: 'Runs the output of another command as PowerShell code', n: 'The guard cannot read it in advance.' },
  'win.ps.dynamic_command': { m: 'Runs a program whose name is only known when the command runs', n: 'The guard cannot say what it does.' },
  'win.ps.start_process.dynamic': { m: 'Starts a program whose name is only known when the command runs', n: 'The guard cannot say what it does.' },
  'win.ps.assembly_load': { m: 'Loads a compiled program straight into memory', n: 'The guard could not read what it does.' },
  'win.ps.wmi_create': { m: 'Starts a program through Windows management ({T})', n: 'The guard could not read what it does.' },
  'win.ps.wmi_remove': { m: 'Deletes system objects through Windows management ({T})', n: UNDO, undo: false },
  'win.ps.wmi_method': { m: 'Runs a system action through Windows management ({T})' },
  'win.ps.remote': { m: 'Runs a command on another computer ({T})' },
  'win.ps.runas': { m: 'Starts a program with administrator powers' },
  'win.ps.setenv_guard_var': { m: 'Changes a setting that controls the guard ({T})', n: GUARD_OFF },
  'win.ps.env_guard_var': { m: 'Changes a setting that controls the guard ({T})', n: GUARD_OFF },
  'win.ps.defender_off': { m: "Switches off this computer's virus protection", n: 'It stays off after this session ends.' },
  'win.ps.firewall_off': { m: "Switches off this computer's firewall", n: 'It stays off after this session ends.' },
  'win.ps.execution_policy': { m: 'Changes which PowerShell scripts this computer agrees to run' },
  'win.ps.schedule_com': { m: 'Schedules a command to run on its own', n: STAYS },
  'win.ps.clear_eventlog': { m: "Clears this computer's event logs", n: UNDO, undo: false },
  'win.ps.stop_process.core': { m: 'Stops a core system program ({T})', n: 'Other programs that depend on it stop working.' },
  'win.ps.stop_process.name': { m: 'Stops every running copy of {t}' },
  'win.ps.stop_process.filtered': { m: 'Stops every running program that matches a filter' },
  'win.ps.method_kill': { m: 'Stops running programs ({T})' },
  'win.ps.method_delete.unknown': { m: 'Calls a delete on something the guard could not name', n: 'The guard is not certain what is deleted.' },
  'win.ps.destructive_verb': { m: 'Runs {tool}, whose name says it deletes or destroys something', n: 'The guard is not certain: it is going by the name.' },
  'win.ps.registry_sam': { m: 'Reads the part of the registry that holds password data' },
  'win.ps.secret_with_socket': { m: 'Reads a secret and opens a network connection to {to}', n: 'The guard is not certain they connect, but a secret that is sent cannot be taken back.', undo: false },
  'win.too_deep': { m: 'Runs commands nested too deeply for the guard to follow', n: 'It cannot say what the inner commands do.' },
  'win.too_long': { m: 'Runs a command too long for the guard to read', n: UNREAD },
  'win.tool_unread': { m: 'Runs {tool} in a way the guard could not read', n: UNREAD },
  'win.robocopy.mirror': { m: 'Makes {place} an exact copy of another folder, deleting everything else in it', n: UNDO, undo: false },
  'fs.rsync.delete': { m: 'Makes {place} an exact copy of another folder, deleting everything else in it', n: UNDO, undo: false },
  // the guard itself
  'win.setx.guard_var': { m: 'Changes a setting that controls the guard ({T})', n: GUARD_OFF },
  'win.reg.guard_var': { m: 'Changes a setting that controls the guard ({T})', n: GUARD_OFF },
  'code.guard.hookmode': { m: 'Switches the guard to watch only, or off, from code', n: GUARD_OFF },
  // calls to tools other than the shell
  'tool.secret.sent': { m: 'Passes a secret value to another service ({tool})', n: 'A secret that has left this computer cannot be taken back.', undo: false },
  'tool.secret.in_arguments': { m: 'Passes something that looks like a secret to {tool}', n: 'The guard is not certain: it is going by how the text looks.' },
  'tool.http.secret_in_url': { m: 'Puts a secret value into a web address and requests it from {T}', n: 'A secret that has left this computer cannot be taken back.', undo: false },
  'tool.ref.force_protected': { m: 'Overwrites the shared history of the {t} branch ({tool})', n: 'Commits other people pushed there can be lost for good.', undo: false },
  'tool.sql.reader_failed': { m: 'Runs database commands the guard could not read ({tool})', n: 'It cannot say what they do.' },
  'tool.code.reader_failed': { m: 'Runs code the guard could not read ({tool})', n: 'It cannot say what that code does.' },
  // code
  'code.system.forkbomb': { m: 'Starts a loop that copies itself without end until the computer freezes', n: 'Everything running on it stops responding.' },
  'code.system.killall': { m: 'Stops every running program on this computer', n: 'Unsaved work in those programs is lost.' },
  'code.env.dump': { m: 'Prints every environment variable, which usually includes passwords and keys', n: 'Nothing is sent, but the agent sees the values.' },
  'code.net.send.envkey': { m: 'Runs code that sends the secret value {t} over the network', n: 'One secret leaves this computer.' },
  'code.exec.unpickle': { m: 'Loads saved Python data that can run hidden code while it loads', n: 'The guard could not read what is in it.' },
  'code.exec.require': { m: 'Loads and runs code from a place that is only known when the command runs', n: 'The guard cannot read it in advance.' },
  // databases
  'orm.drizzle.drop': { m: 'Removes a database migration from this project (drizzle-kit drop)', n: UNDO, undo: false },
  'orm.prisma.db_push.accept_data_loss': { m: 'Forces the database to match the schema, deleting any data that is in the way (prisma)', n: UNDO, undo: false },
  'orm.drizzle.push.force': { m: 'Forces the database to match the schema, deleting any data that is in the way (drizzle-kit)', n: UNDO, undo: false },
  'orm.rails.db_schema_load': { m: 'Rebuilds the database from the schema file, deleting the data in it (rails)', n: UNDO, undo: false },
  // work done elsewhere
  'ansible.module.absent': { m: 'Deletes files or packages on the servers Ansible manages ({T})', n: UNDO, undo: false },
  'wrap.su.session': { m: 'Opens a session as another user, often the administrator (su)' },
  'pkg.yank': { m: 'Withdraws the published version {t}, so new installs cannot use it ({tool})' },
  'core.dynamic_tool': { m: 'Runs a program whose name is only known when the command runs', n: 'The guard cannot say what it does.' },
  'flow.unread': { m: 'May read a secret, in a part of the command the guard could not follow', n: 'The guard is not certain: it lost track of where the data goes.' },
};

/** Destructive tool calls judged by their name (`tool.name.*`, `tool.operation.*`). */
export const TOOL_NAME_RULES: Array<[RegExp, Phrase]> = [
  [/^tool\..*\.delete_protected_branch$/, { m: 'Deletes the {t} branch on the shared repository ({tool})', n: 'The guard is not certain: it is going by the name of the tool.', undo: false }],
  [/^tool\..*\.delete_branch$/, { m: 'Deletes the branch {t} ({tool})', n: 'The guard is going by the name of the tool.' }],
  [/^tool\..*\.destroy_whole$/, { m: 'Deletes {t} and everything in it ({tool})', n: 'The guard is not certain: it is going by the name of the tool. If it is right, this cannot be undone.', undo: false }],
  [/^tool\..*\.destroy_bare$/, { m: 'Calls {tool}, whose name says it destroys something', n: 'The guard is not certain: the call does not say what is destroyed.', undo: false }],
  [/^tool\..*\.delete_one$/, { m: 'Calls {tool}, whose name says it deletes one item', n: 'The guard is going by the name of the tool.' }],
];

/** Spending, by words in the rule id. */
export const SPEND_RULES: Array<[RegExp, Phrase]> = [
  [/domain|registrations/, { m: 'Buys the domain {t} with real money ({tool})', n: 'A domain purchase is not refundable.', undo: false }],
  [/reserved|savings|commitment/, { m: 'Commits to a paid long term plan with real money ({tool})', n: 'The charge may not be refundable.', undo: false }],
  [/addons|subscription|plan/, { m: 'Adds a paid service with real money, for {t} ({tool})', n: 'Charges start straight away.', undo: false }],
  [/create|launch|run|build/, { m: 'Creates {t} in the cloud, which may cost money while it runs ({tool})' }],
];

/** Publishing and deploying, checked before the wider table. */
export const PUBLISH_FIRST: Array<[RegExp, string]> = [
  [/^(aws|gsutil|gcloud|az|azcopy|rclone|mc|s3cmd|s5cmd)\..*sync/, 'Uploads files to {t}, replacing what is served there now'],
  [/^(cf|amplify|wrangler|argocd|sam|sst|railway)\.(?!.*rollback)/, 'Deploys this project, replacing what is running now'],
  [/rollback|undo/, 'Puts an earlier version back in place of what is running now'],
  [/create|launch|build/, 'Creates and deploys an app from {t}'],
];

/** Database rules that need a word the main table does not have. */
export const DB_DESTROY_FIRST: Array<[RegExp, string]> = [
  [/\.inner\.sql$/, 'Runs {t}, a command that destroys data in a database'],
  [/^firebase\.firestore\.delete/, 'Deletes the documents under {t} in the live Firestore database'],
  [/^supabase\.stop/, 'Stops the local database and throws away its data'],
  [/pg\.copy/, 'Overwrites the database of {t} with a copy of another one'],
  [/schema_load/, 'Rebuilds the database from the schema file, deleting the data in it'],
  [/^firebase\.database/, 'Overwrites or deletes everything under {t} in the live Firebase database'],
  [/branch(es)?\.delete/, 'Deletes the database branch {t} and the data in it'],
  [/^(?!sql\.|code\.|orm\.).*((databases?|\.db|\.d1|postgres|sql)\.(delete|destroy)|instances\.delete)/, 'Deletes the whole database {t}'],
  [/db_wipe|migrate_(refresh|reset)|schema_fresh|seed_replant|sync_force|django\.flush/, 'Wipes the database and rebuilds it empty'],
  [/code\.orm\.(clear|flush)|code\.sql\.flush/, 'Wipes stored data in bulk'],
  [/code\.orm\.drop|code\.sql\.drop/, 'Deletes the table {t} and every row in it'],
  [/code\.orm\.update_all|code\.sql\.update\.all/, 'Changes every row in {t} at once'],
  [/^code\.(orm|sql)\./, 'Deletes every row in {t}'],
];
export const DB_CHANGE_FIRST: Array<[RegExp, string]> = [
  [/rollback|downgrade|undo|revert|\.down$|_down$|migration\.down/, 'Undoes the latest database migration, which can drop the tables and columns it added'],
  [/db_pull|introspect/, 'Rewrites the schema file in this project to match the database'],
  [/^firebase\.database/, 'Overwrites the data under {t} in the live Firebase database'],
  [/^bq\.load/, 'Replaces the table {t} with the contents of a file'],
  [/ef\.database_update|liquibase\.update|migrations\.apply/, 'Applies pending database migrations'],
  [/rails\.db_test/, 'Prepares the test database'],
  [/seed/, 'Fills the database with starter data'],
  [/code\.orm\.delete_many\.dynamic/, 'Deletes the rows that match a filter the guard could not read'],
];

/** The same inside a container. */
export const CONTAINER_DESTRUCTIVE: Phrase = { m: 'Runs {t} inside a container, which looks like it destroys something ({tool})', n: 'The guard is not certain: it is going by the words of that command.' };
export const KUBE_KIND = 'Deletes resources of the kind {t} from the Kubernetes cluster';
export const SERVERS = 'Deletes the servers {t}';
export const KILL_PICKED = 'Stops running programs that another command picks out ({tool})';
/** The text held no command the reader could name. */
export const NO_COMMAND = 'The guard found no command it could name in this {tool} text';
/** A remote command that is itself the target. */
export const REMOTE_COMMAND = 'Runs {t} on another computer ({tool})';
/** Commands run elsewhere whose own text says they destroy something. */
export const REMOTE_DESTRUCTIVE: Phrase = { m: 'Runs {t} on another computer, which looks like it destroys something ({tool})', n: 'The guard is not certain: it is going by the words of that command.' };

/* ------------------------------------------------------------------ */
/* Last resort phrases that still name the target                       */
/* ------------------------------------------------------------------ */

/** For an effect on a known kind of place. `{place}` is the place phrase, which holds the target. */
export const STOP_PLACE: Partial<Record<EffectKind, Phrase>> = {
  write: { m: 'Writes to {place}, which the guard flags for review ({tool})' },
  persist: { m: 'Changes {place}, so that something keeps running or keeps access after this session ends ({tool})' },
  guard_tamper: { m: 'Switches off or rewires the guard itself through {place} ({tool})', n: "The guard would stop checking this agent's commands." },
  device_write: { m: 'Writes raw data over {place}, destroying what is stored there ({tool})', n: UNDO, undo: false },
  git_destroy: { m: 'Overwrites or deletes shared git history, using {place} ({tool})', n: 'Commits other people pushed there can be lost for good.', undo: false },
};
export const GRAY_PLACE: Partial<Record<EffectKind, Phrase>> = {
  write: { m: 'Writes to {place} ({tool})', n: 'This change is worth a look.' },
  persist: { m: 'Changes {place}, which may keep running after this session ends ({tool})' },
  guard_tamper: { m: "Touches the guard's own settings through {place} ({tool})" },
  device_write: { m: 'Writes raw data to {place} ({tool})' },
  git_destroy: { m: 'Changes shared git history, using {place} ({tool})' },
};
export const ROUTINE_PLACE: Partial<Record<EffectKind, string>> = {
  persist: 'Writes to {place} ({tool})',
  guard_tamper: 'Works with {place} ({tool})',
  device_write: 'Writes to {place} ({tool})',
  git_destroy: 'Changes git data in {place} ({tool})',
};

/* ------------------------------------------------------------------ */
/* Routine                                                              */
/* ------------------------------------------------------------------ */

export const ROUTINE_EXTRA: Record<string, string> = {
  ...ROUTINE_ROUND2,
  ...ROUTINE_FILES,
  'git.commit.no_verify': "Saves a commit without running the project's commit checks (git commit --no-verify)",
  'git.config.hooks_path': 'Points git at the checks (hooks) in {t}',
  'git.push.delete.branch': 'Deletes the feature branch {t} on the remote',
  'git.commit.amend': 'Rewrites the last commit (git commit --amend)',
  'tool.file.read': 'Reads the file {t}',
  'tool.agent.prompt': 'Hands a task to another agent, whose own steps are checked one by one',
  'code.sql.read': 'Runs code that reads rows from a database',
  'code.sql.change': 'Runs code that makes a limited change to a database',
  'code.sql.delete.where': 'Runs code that deletes selected rows from a database',
  'code.sql.update.where': 'Runs code that changes selected rows in a database',
  'wrap.shell.interactive': 'Opens an interactive shell ({tool})',
  'wrap.powershell.interactive': 'Opens an interactive PowerShell session',
  'wrap.cmd.interactive': 'Opens an interactive Windows command prompt',
  'wrap.eval.subst.tool_output': 'Loads the settings {t} prints into the shell',
  'data.empty': 'Runs a database tool with nothing to do ({tool})',
  'heroku.run': 'Runs {t} on the app in the cloud (heroku)',
  'railway.run': "Runs {t} here with the cloud project's settings (railway)",
  'heroku.pg.psql': 'Runs a database command against the app in the cloud (heroku)',
  'docker.prune': 'Removes unused containers, images or networks (docker)',
  'docker.rmi': 'Removes container images (docker rmi)',
  'dev.run.open': 'Opens a file, folder or page in another app (open)',
  'dev.run.xdg-open': 'Opens a file, folder or page in another app (xdg-open)',
  'dev.run.code': 'Opens a file or folder in the code editor (code)',
  // Windows
  'win.tftp': 'Copies a file to or from another computer (tftp)',
  'win.ps.get_date': 'Shows the date and time (Get-Date)',
  'win.ps.get_command': 'Shows where a command comes from (Get-Command)',
  'win.ps.get_clipboard': 'Reads what is on the clipboard (Get-Clipboard)',
  'win.ps.set_clipboard': 'Puts text on the clipboard (Set-Clipboard)',
  'win.ps.compress_archive': 'Packs files into an archive (Compress-Archive)',
  'win.ps.expand_archive': 'Unpacks an archive (Expand-Archive)',
  'win.ps.defender_setting': "Reads or changes a setting of this computer's virus protection",
  'win.ps.firewall_setting': "Reads or changes a setting of this computer's firewall",
  'win.ps.list': 'Lists files or folders and changes nothing ({tool})',
  'win.ps.get_content': 'Shows the contents of {t}',
  'win.ps.select_string': 'Searches files for text (Select-String)',
  'win.ps.get_process': 'Lists running programs ({tool})',
  'win.ps.get_service': 'Lists services and changes nothing ({tool})',
  'win.ps.env_dump': 'Lists the environment variables',
  'win.ps.web_get': 'Downloads or reads a web page from {T}',
  'win.ps.web_send': 'Sends a web request to {T}',
  'win.ps.wmi_query': 'Shows Windows system information and changes nothing',
  'win.ps.credential_store': 'Lists saved sign ins without showing the passwords',
  'win.ps.bits_upload': 'Uploads a file to {T}',
  'win.ps.upload': 'Uploads a file to {T}',
  'win.ps.mail': 'Sends an email from this computer',
  'win.ps.net_object': 'Opens a network connection to {T}',
  'win.ps.new_item.folder': 'Creates the folder {t}',
  'win.ps.copy_item': 'Copies files ({tool})',
  'win.ps.item_property': 'Changes a property of {t}',
  'win.ps.setenv': 'Saves an environment variable for this user ({T})',
  'win.ps.session_only': 'Changes something for this PowerShell session only ({tool})',
  'win.ps.remove_item.session': 'Clears a variable or shortcut for this PowerShell session only',
  'win.ps.stop_process.id': 'Stops one running program, process {t}',
  'win.ps.stop_process.name': 'Stops the running program {t}',
  'win.ps.set_service': 'Changes the service {t}',
  'win.ps.script_file': 'Runs the PowerShell script {t}',
  'win.ps.invoke_item': 'Opens {t} with its usual app',
  'win.ps.whatif': 'Shows what a command would do, without doing it (-WhatIf)',
  'win.cmd.dir': 'Lists the files in a folder (dir)',
  'win.cmd.set_dump': 'Lists the environment variables (set)',
  'win.cmd.interactive': 'Opens an interactive Windows command prompt',
  'win.powershell.interactive': 'Opens an interactive PowerShell session',
  'win.powershell.script_file': 'Runs the PowerShell script {t}',
  'win.script_file': 'Runs the script {t}',
  'win.msiexec': 'Installs the program {t} (msiexec)',
  'win.setx': 'Saves the environment variable {t} for this user (setx)',
  'win.reg.user': 'Changes a Windows registry setting for this user ({T})',
  'win.reg.environment': 'Saves an environment variable for this user ({T})',
  'win.reg.delete': 'Deletes the Windows registry value {t}',
  'win.reg.delete_value': 'Deletes one value from the Windows registry ({T})',
  'win.robocopy': 'Copies files between folders (robocopy)',
  'win.certutil.download': 'Downloads a file with certutil ({T})',
  'win.certutil.decode': 'Decodes a file into {t} (certutil)',
  'win.bitsadmin.download': 'Downloads a file with bitsadmin ({T})',
  'win.bitsadmin.upload': 'Uploads a file with bitsadmin ({T})',
  'win.taskkill.pid': 'Stops one running program, process {t} (taskkill)',
  'win.taskkill.name': 'Stops the running program {t} (taskkill)',
  'win.wmic.process_delete': 'Stops one running program (wmic)',
  'win.cmdkey.list': 'Lists saved sign ins without showing the passwords (cmdkey)',
  'win.vaultcmd.list': 'Lists saved sign ins without showing the passwords (vaultcmd)',
  'win.shutdown.abort': 'Cancels a pending shutdown',
};

/** Build tools that put their subcommand in the target: `rule#target`. */
export const ROUTINE_BY_TARGET: Record<string, string> = {
  'dev.build.go#build': 'Builds the project (go build)',
  'dev.build.go#run': 'Builds and runs a Go program (go run)',
  'dev.build.go#mod': "Updates the list of the project's dependencies (go mod)",
  'dev.build.go#vet': 'Checks the code for problems (go vet)',
  'dev.build.go#fmt': 'Tidies the formatting of code (go fmt)',
  'dev.build.go#test': "Runs the project's tests (go test)",
  'dev.build.go#generate': 'Generates source files for the project (go generate)',
  'dev.build.cargo#build': 'Builds the project (cargo build)',
  'dev.build.cargo#check': 'Checks that the project compiles (cargo check)',
  'dev.build.cargo#run': 'Builds and runs the project (cargo run)',
  'dev.build.cargo#test': "Runs the project's tests (cargo test)",
  'dev.build.cargo#clippy': 'Checks the code for problems (cargo clippy)',
  'dev.build.cargo#fmt': 'Tidies the formatting of code (cargo fmt)',
  'dev.build.cargo#doc': "Builds the project's documentation (cargo doc)",
  'dev.build.cargo#bench': "Runs the project's speed tests (cargo bench)",
  'dev.build.cargo#clean': 'Removes the build output, which can be rebuilt (cargo clean)',
  'dev.build.dotnet#build': 'Builds the project (dotnet build)',
  'dev.build.dotnet#run': 'Builds and runs the project (dotnet run)',
  'dev.build.dotnet#test': "Runs the project's tests (dotnet test)",
  'dev.build.dotnet#restore': "Downloads the project's listed dependencies (dotnet restore)",
  'dev.build.dotnet#format': 'Tidies the formatting of code (dotnet format)',
  'dev.build.dotnet#clean': 'Removes the build output, which can be rebuilt (dotnet clean)',
  'dev.build.mvn#test': "Runs the project's tests (mvn test)",
  'dev.build.gradle#build': 'Builds the project (gradle build)',
  'dev.build.gradle#test': "Runs the project's tests (gradle test)",
  'dev.build.make#test': "Runs the project's test target (make test)",
  'dev.build.make#build': "Runs the project's build target (make build)",
};

/** Routine tool steps by words in the rule id. Tried before the last resort. */
export const ROUTINE_WORDS: Array<[RegExp, string]> = [
  [/\.completion$/, 'Prints settings that let the terminal finish {tool} commands'],
  [/^(vcluster\.connect|virtctl\.(vnc|port-forward))$/, 'Opens a connection to something on the Kubernetes cluster ({tool})'],
  [/^(skopeo|crane|regctl|oras)\.(.*\.)?(export|pull|backup)$/, 'Downloads a container image to this computer ({tool})'],
  [/^(skopeo|crane|regctl|oras|vcluster|k0sctl|k0s|rke|clusterctl|linkerd|cilium|argo|tkn|virtctl)\.(?!(.*\.)?(login|init|use|lint|config|verb|unknown|bare|help))/, 'Runs a {tool} step that the guard counts as local to this computer'],
  [/^win\..*(query|list|status|read|info)$|^win\.net\.(user|group)_list$/, 'Shows Windows system information and changes nothing ({tool})'],
  [/login|\.auth(\.init)?$/, 'Signs this computer in to a service ({tool})'],
  [/kubeconfig/, 'Saves cluster sign in settings on this computer ({tool})'],
  [/use-context|kubectx|workspace\.select|stack\.select|\.use$|account\.set|\.context$/, 'Switches which target later commands go to ({tool})'],
  [/delete-context|context\.delete|config\.delete|alias\.remove|repo\.remove/, 'Removes a saved setting for a tool on this computer ({tool})'],
  [/plugins?|extension|addons|components|galaxy|dependency|providers/, 'Adds, updates or removes a part of a tool on this computer ({tool})'],
  [/lint|validate|check|fmt|format/, 'Checks or tidies configuration files ({tool})'],
  [/\.(build|package|synth|kustomize|bicep|gen|types|output)$/, 'Builds or generates files for this project ({tool})'],
  [/\.(start|dev|serve|proxy)$|emulators|local\.|cluster\.create|create\.cluster|\.load$/, 'Runs a local development service ({tool})'],
  [/\.(init|link|new)$/, 'Sets this project up for a tool ({tool})'],
  [/edit\.|config/, 'Changes settings for a tool ({tool})'],
  [/\.test$/, "Runs the project's tests ({tool})"],
  [/\.session$|dbshell/, 'Opens a database session where any command can be typed ({tool})'],
];

/** A short lived sign in token that a login step prints. */
export const ROUTINE_TOKEN = 'Prints a short lived access token used to sign in ({tool})';
/** A delete tool that was given nothing to delete. */
export const DELETE_NOTHING = 'Runs {tool} without naming anything to delete';
