// Installed by `dashclaw install cline` (dashclaw_pretool_cline). Do not edit:
// the next install overwrites it.
//
// The Cline CLI on Windows runs this file with node. Cline runs the tool call
// unless this file prints a cancel answer, so every failure ends in one.
// import() works whether node treats this file as a CommonJS or an ES module.
const CANCEL = '{"cancel":true,"errorMessage":"DashClaw could not finish its check, so this tool call was cancelled. If this keeps happening, run: dashclaw install cline"}';
let answered = false;
let writeSync = null;
function answer(text) {
  if (answered) return;
  answered = true;
  if (writeSync) { writeSync(1, `${text}\n`); process.exit(0); }
  process.stdout.write(`${text}\n`, () => process.exit(0));
}
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try { process.on(name, () => answer(CANCEL)); } catch { /* not a signal on this platform */ }
}
process.on('uncaughtException', () => answer(CANCEL));
process.on('unhandledRejection', () => answer(CANCEL));
// The CLI drops a hook after 120 seconds and runs the call.
setTimeout(() => answer(CANCEL), 115000);

Promise.all([import('node:child_process'), import('node:fs')]).then(([{ spawn }, fs]) => {
  writeSync = fs.writeSync;
  const child = spawn(
    __DASHCLAW_PYTHON__,
    // -E and -s: PYTHONPATH or HOME could point Python at modules in the repository.
    ['-E', '-s', __DASHCLAW_ADAPTER__, '--agent-id', __DASHCLAW_AGENT_ID__, ...process.argv.slice(2)],
    { stdio: ['inherit', 'pipe', 'ignore'], windowsHide: true },
  );
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.on('error', () => answer(CANCEL));
  child.on('close', (code) => {
    const text = out.trim();
    const clean = code === 0 && (text === '{}' || (text.startsWith('{"cancel":true,') && text.endsWith('}')));
    answer(clean ? text : CANCEL);
  });
}).catch(() => answer(CANCEL));
