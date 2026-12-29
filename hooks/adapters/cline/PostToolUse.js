// Installed by `dashclaw install cline` (dashclaw_posttool_cline). Do not edit:
// the next install overwrites it.
//
// Reports the outcome of a call that already ran. It prints nothing, because a
// Cline post hook could cancel the run, and reporting must never do that.
import('node:child_process').then(({ spawnSync }) => {
  spawnSync(
    __DASHCLAW_PYTHON__,
    ['-E', '-s', __DASHCLAW_ADAPTER__, '--agent-id', __DASHCLAW_AGENT_ID__, ...process.argv.slice(2)],
    { stdio: ['inherit', 'ignore', 'ignore'], timeout: 60000, windowsHide: true },
  );
}).catch(() => {}).then(() => process.exit(0));
