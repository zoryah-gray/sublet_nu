import { NextResponse } from 'next/server';
import { buildAuthorizeUrl, createLoginValues } from '@/app/lib/auth/cognito';
import { getAuthConfig } from '@/app/lib/auth/config';
import { PKCE_MAX_AGE_SECONDS, cookieNames, cookieOptions, noStore } from '@/app/lib/auth/cookies';
import { encodePkceCookie } from '@/app/lib/auth/pkce';

/**
 * Starts sign-in: stores fresh state/verifier/nonce in a 10-minute cookie and
 * redirects to Cognito's hosted UI, which forwards straight to Google.
 * Returns: `NextResponse`: redirect to Cognito /oauth2/authorize
 */
export async function GET(): Promise<NextResponse> {
  const config = getAuthConfig();
  const login = createLoginValues();
  const response = NextResponse.redirect(await buildAuthorizeUrl(config, login));
  response.cookies.set(cookieNames().pkce, encodePkceCookie(login), cookieOptions(PKCE_MAX_AGE_SECONDS));
  return noStore(response);
}
