import { NextResponse, type NextRequest } from 'next/server';
import { exchangeCode, revokeRefreshToken } from '@/app/lib/auth/cognito';
import { getAuthConfig } from '@/app/lib/auth/config';
import { cookieNames, cookieOptions, noStore, setSessionCookies, tokensFitInCookies, type SessionTokens } from '@/app/lib/auth/cookies';
import { loginErrorFromCognito, type LoginErrorCode } from '@/app/lib/auth/login-errors';
import { decodePkceCookie } from '@/app/lib/auth/pkce';
import { verifyAccessToken } from '@/app/lib/auth/tokens';

/**
 * OAuth callback. Exchanges the code for tokens, verifies the access token, sets the
 * session cookies and redirects to a freshly built /browse URL (no query or fragment).
 * Input: `request` (NextRequest): GET ?code&state (or ?error)
 * Returns: `NextResponse`: redirect to /browse, or /login?error=<code> with no token cookies
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const config = getAuthConfig();
  const names = cookieNames();
  const params = request.nextUrl.searchParams;

  const finish = (url: URL, tokens?: SessionTokens): NextResponse => {
    const response = NextResponse.redirect(url);
    response.cookies.set(names.pkce, '', cookieOptions(0));
    if (tokens) setSessionCookies(response.cookies, tokens);
    return noStore(response);
  };
  const fail = (code: LoginErrorCode): NextResponse => finish(new URL(`/login?error=${code}`, config.appUrl));

  if (params.get('error')) return fail(loginErrorFromCognito(params.get('error_description')));

  const login = decodePkceCookie(request.cookies.get(names.pkce)?.value);
  if (!login) return fail('failed');

  let tokens: SessionTokens;
  try {
    const exchanged = await exchangeCode(config, params, login);
    tokens = exchanged.tokens;
    const access = await verifyAccessToken(tokens.accessToken, config);
    // Both tokens must describe the same user.
    if (access.status !== 'valid' || access.claims.sub !== exchanged.sub) return fail('failed');
  } catch {
    return fail('failed');
  }
  if (!tokensFitInCookies(tokens)) {
    // No cookie will hold it, so logout could never revoke it.
    if (tokens.refreshToken) await revokeRefreshToken(config, tokens.refreshToken);
    return fail('failed');
  }

  return finish(new URL('/browse', config.appUrl), tokens);
}
