/**
 * True when middleware attests that a person is signed in to the dashboard, as
 * opposed to an API key or an OAuth token that an agent may hold. Middleware
 * strips the header from every incoming request before it sets its own.
 */
export function isHumanSession(request: Request): boolean {
  return ['session', 'local-admin', 'trial'].includes(request.headers.get('x-auth-kind') ?? '');
}
