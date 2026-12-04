import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { peticionDeAppDelGuardia } from './app/_lib/app-del-guardia';

const ROLE_PATHS = {
  SUPERADMIN: 'superadmin',
  ADMIN: 'admin',
  SUPERVISOR: 'supervisor',
  GUARDIA: 'guardia',
} as const;
// El puente de los Android instalados solo habilita GPS bajo /app/supervisor.
const ADMIN_REFERENCE_ANDROID = '/app/supervisor/ronda-patron';

export async function middleware(request: NextRequest) {
  const accessToken = request.cookies.get('sentrycore_access')?.value;
  const refreshToken = request.cookies.get('sentrycore_refresh')?.value;
  const requestedRole = request.nextUrl.pathname.split('/')[2];
  const guardApp = peticionDeAppDelGuardia(request.headers);
  const session = accessToken ? await resolveSession(request, accessToken) : null;
  if (session) {
    const { role, billingOnly } = session;
    if (role === 'GUARDIA' && !guardApp) {
      return clearSessionAndRedirect(request);
    }

    const canUseAndroidReference = role === 'ADMIN' && guardApp && !billingOnly;
    const androidReferencePage = request.nextUrl.pathname === ADMIN_REFERENCE_ANDROID;
    const requestedView = request.nextUrl.searchParams.get('vista');
    if (canUseAndroidReference) {
      if (request.nextUrl.pathname === '/app/admin' && requestedView === 'ronda-patron') {
        return NextResponse.redirect(new URL(ADMIN_REFERENCE_ANDROID, request.url));
      }
      // Recupera la navegación de un WebView que ya tenía el menú anterior abierto.
      if (androidReferencePage && requestedView && requestedView !== 'ronda-patron') {
        return NextResponse.redirect(new URL(`/app/admin${request.nextUrl.search}`, request.url));
      }
    }
    if (androidReferencePage && !canUseAndroidReference) {
      return NextResponse.redirect(new URL(role === 'SUPERVISOR'
        ? '/app/supervisor?vista=ronda-patron' : `/app/${ROLE_PATHS[role]}`, request.url));
    }

    const expectedPath = ROLE_PATHS[role];

    if (requestedRole !== expectedPath && !androidReferencePage) {
      return NextResponse.redirect(new URL(`/app/${expectedPath}`, request.url));
    }

    if (billingOnly && request.nextUrl.searchParams.get('vista') !== 'facturacion') {
      return NextResponse.redirect(new URL('/app/admin?vista=facturacion', request.url));
    }

    if (role === 'ADMIN') {
      const headers = new Headers(request.headers);
      headers.delete('x-sentrycore-billing-only');
      if (billingOnly) headers.set('x-sentrycore-billing-only', '1');
      return NextResponse.next({ request: { headers } });
    }
    return NextResponse.next();
  }

  // A guard's WebView can resume while another tab is already rotating the
  // refresh cookie. Let the home screen recover it using the browser's lock.
  if (guardApp && (requestedRole === 'guardia' || request.cookies.has('sentrycore_company'))) {
    return redirectToHome(request);
  }
  if (refreshToken) {
    return refreshSession(request, refreshToken);
  }
  return clearSessionAndRedirect(request);
}

async function resolveSession(
  request: NextRequest,
  accessToken: string,
): Promise<{ role: keyof typeof ROLE_PATHS; billingOnly: boolean } | null> {
  const apiUrl = process.env.API_INTERNAL_URL;
  if (!apiUrl) return null;

  try {
    const response = await fetch(`${apiUrl}/auth/session`, {
      headers: {
        cookie: `sentrycore_access=${accessToken}`,
        'x-request-id': request.headers.get('x-request-id') ?? crypto.randomUUID(),
      },
      cache: 'no-store',
    });
    if (!response.ok) return null;

    const result = (await response.json()) as {
      user?: { role?: string; billingOnly?: boolean } | null;
    };
    return result.user?.role && result.user.role in ROLE_PATHS
      ? { role: result.user.role as keyof typeof ROLE_PATHS, billingOnly: result.user.role === 'ADMIN' && result.user.billingOnly === true }
      : null;
  } catch {
    return null;
  }
}

async function refreshSession(request: NextRequest, refreshToken: string) {
  const apiUrl = process.env.API_INTERNAL_URL;
  const webOrigin = process.env.WEB_ORIGIN || process.env.WEB_PUBLIC_URL;
  if (!apiUrl || !webOrigin) return redirectToHome(request);

  try {
    const response = await fetch(`${apiUrl}/auth/refresh`, {
      method: 'POST',
      headers: {
        cookie: `sentrycore_refresh=${refreshToken}`,
        origin: new URL(webOrigin).origin,
      },
      cache: 'no-store',
    });
    if (response.status === 401) return clearSessionAndRedirect(request);
    if (!response.ok) return redirectToHome(request);

    const cookies = response.headers.get('set-cookie')?.split(/, (?=sentrycore_)/) ?? [];
    if (!cookies.some(cookie => cookie.startsWith('sentrycore_access='))) return redirectToHome(request);
    const redirect = NextResponse.redirect(request.nextUrl);
    for (const cookie of cookies) {
      redirect.headers.append('set-cookie', cookie);
    }
    return redirect;
  } catch {
    return redirectToHome(request);
  }
}

function redirectToHome(request: NextRequest) {
  return NextResponse.redirect(new URL('/', request.url));
}

function clearSessionAndRedirect(request: NextRequest) {
  const response = redirectToHome(request);
  response.cookies.delete('sentrycore_access');
  response.cookies.delete('sentrycore_refresh');
  return response;
}

export const config = {
  matcher: ['/app/:path*'],
};
