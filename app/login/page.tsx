import LoginClient from './LoginClient';

// Read the hosted flag per request, not at build time.
export const dynamic = 'force-dynamic';

export default async function LoginPage() {
  const localAuthEnabled = !!process.env.DASHCLAW_LOCAL_ADMIN_PASSWORD;

  return <LoginClient localAuthEnabled={localAuthEnabled} hostedMode={process.env.DASHCLAW_HOSTED === 'true'} />;
}
