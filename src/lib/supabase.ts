import { createClient, type SupabaseClient, type Session, type User } from '@supabase/supabase-js';

// Retrieve Supabase environment variables safely
const rawSupabaseUrl = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_URL) || 
  (typeof process !== 'undefined' && (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL)) || 
  '';

const rawAnonKey = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_ANON_KEY) || 
  (typeof process !== 'undefined' && (process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY)) || 
  '';

// Clean values and filter out stale/invalid project references
const cleanUrl = rawSupabaseUrl.trim();
const cleanKey = rawAnonKey.trim();

// Check if credentials are meaningfully configured (not empty and not the defunct project)
export const isSupabaseConfigured = Boolean(
  cleanUrl && 
  cleanKey && 
  cleanKey.length > 20 &&
  !cleanUrl.includes('igpcvwwcixqzpdvflnac')
);

export const supabaseUrl = isSupabaseConfigured ? cleanUrl : '';
export const supabaseAnonKey = isSupabaseConfigured ? cleanKey : '';

/**
 * Supabase client instance.
 * Connects to the user's real Supabase project with session persistence.
 * If credentials are not yet configured, initializes a placeholder client to prevent runtime crashes.
 */
export const supabase: SupabaseClient = createClient(
  isSupabaseConfigured ? supabaseUrl : 'https://placeholder-project.supabase.co',
  isSupabaseConfigured ? supabaseAnonKey : 'placeholder-anon-key',
  {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      flowType: 'pkce',
    },
  }
);

/**
 * Helper to check Supabase connection status and active project ref
 */
export function getSupabaseStatus(): { connected: boolean; url: string; projectRef: string } {
  const projectRef = supabaseUrl ? supabaseUrl.replace(/https?:\/\//, '').split('.')[0] : '';
  return {
    connected: isSupabaseConfigured,
    url: projectRef ? `${projectRef}.supabase.co` : 'not configured',
    projectRef,
  };
}

/**
 * Safely retrieves any cached session from localStorage (Supabase or Demo).
 * Enables instant session recovery on page refresh without waiting for network calls.
 */
export function getCachedSession(): { session: Session | null; user: User | null } {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') {
    return { session: null, user: null };
  }

  try {
    // 1. Check demo session first
    const demoAuth = localStorage.getItem('notibook_demo_auth');
    if (demoAuth) {
      const parsed = JSON.parse(demoAuth);
      if (parsed?.session) {
        return { session: parsed.session, user: parsed.user || null };
      }
    }

    // 2. Check Supabase persisted session
    const status = getSupabaseStatus();
    const primaryKey = status.projectRef ? `sb-${status.projectRef}-auth-token` : null;
    
    let supabaseAuthStr: string | null = primaryKey ? localStorage.getItem(primaryKey) : null;
    
    if (!supabaseAuthStr) {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith('sb-') && key.endsWith('-auth-token')) {
          supabaseAuthStr = localStorage.getItem(key);
          break;
        }
      }
    }

    if (supabaseAuthStr) {
      const parsed = JSON.parse(supabaseAuthStr);
      const sessionObj = parsed.session || parsed;
      if (sessionObj?.access_token && sessionObj?.user) {
        return { session: sessionObj, user: sessionObj.user };
      }
    }
  } catch (err) {
    console.warn('[Auth] Error reading cached session:', err);
  }

  return { session: null, user: null };
}

/**
 * Initiates standard Supabase Google OAuth sign-in flow.
 * Directs the user's browser to the official Google authentication consent screen
 * and redirects back to the application once authenticated.
 */
export async function signInWithGoogleOAuth(redirectTo?: string): Promise<{
  error: Error | null;
  session?: Session | null;
  user?: User | null;
}> {
  if (!isSupabaseConfigured) {
    return {
      error: new Error(
        'Supabase is not configured. Please set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in your environment.'
      ),
    };
  }

  try {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
    const targetRedirect = redirectTo || `${origin}/auth/callback`;

    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: targetRedirect,
        queryParams: {
          access_type: 'offline',
          prompt: 'select_account',
        },
      },
    });

    if (error) {
      return { error };
    }

    // In browser environments where automatic redirection is suppressed, navigate explicitly
    if (typeof window !== 'undefined' && data?.url) {
      window.location.assign(data.url);
      return { error: null };
    }

    return { error: null, session: null };
  } catch (err: any) {
    return {
      error: err instanceof Error ? err : new Error('Unable to initiate Google sign-in. Please try again.'),
    };
  }
}

export interface AuthCallbackResult {
  isCallback: boolean;
  session: Session | null;
  user: User | null;
  error: Error | null;
}

/**
 * Handles incoming OAuth redirection (authorization code exchange or provider error).
 * Verifies code exchange, handles PKCE verifier, cleans up URL params, and returns resulting session or error.
 */
export async function handleAuthCallback(): Promise<AuthCallbackResult> {
  if (typeof window === 'undefined') {
    return { isCallback: false, session: null, user: null, error: null };
  }

  const searchParams = new URLSearchParams(window.location.search);
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));

  const isCallbackPath = window.location.pathname === '/auth/callback';
  const code = searchParams.get('code');
  const accessToken = hashParams.get('access_token');
  const errorParam = searchParams.get('error') || hashParams.get('error');
  const errorDescParam = searchParams.get('error_description') || hashParams.get('error_description');
  const errorCodeParam = searchParams.get('error_code') || hashParams.get('error_code');

  const isOAuthCallback = isCallbackPath || Boolean(code) || Boolean(accessToken) || Boolean(errorParam);

  if (!isOAuthCallback) {
    return { isCallback: false, session: null, user: null, error: null };
  }

  console.log('[Auth] Processing OAuth callback...', { isCallbackPath, hasCode: Boolean(code), error: errorParam });

  // 1. Handle error response from Google OAuth or Supabase
  if (errorParam) {
    let cleanMessage = errorDescParam 
      ? decodeURIComponent(errorDescParam.replace(/\+/g, ' '))
      : `Google authentication failed (${errorParam}).`;
    
    if (errorParam === 'access_denied') {
      cleanMessage = 'Google sign-in was cancelled. Please try again.';
    } else if (errorParam === 'redirect_uri_mismatch') {
      cleanMessage = 'OAuth redirect URI mismatch. Please verify your Supabase URL configuration.';
    }

    // Clean up URL parameters to prevent error loops on page refresh
    window.history.replaceState(null, '', '/');

    return {
      isCallback: true,
      session: null,
      user: null,
      error: new Error(cleanMessage),
    };
  }

  if (!isSupabaseConfigured) {
    window.history.replaceState(null, '', '/');
    return {
      isCallback: true,
      session: null,
      user: null,
      error: new Error('Supabase credentials are not configured in this environment.'),
    };
  }

  try {
    // 2. Handle PKCE code exchange
    if (code) {
      // First check if the session was already exchanged by detectSessionInUrl initialization
      const existing = await getSupabaseSession();
      if (existing) {
        window.history.replaceState(null, '', '/');
        return { isCallback: true, session: existing, user: existing.user, error: null };
      }

      // Explicitly exchange authorization code for session
      const { data, error: exchangeError } = await supabase.auth.exchangeCodeForSession(code);
      if (exchangeError) {
        // Fallback check: in case exchangeCodeForSession raced with internal auto-exchange
        const recovered = await getSupabaseSession();
        if (recovered) {
          window.history.replaceState(null, '', '/');
          return { isCallback: true, session: recovered, user: recovered.user, error: null };
        }
        window.history.replaceState(null, '', '/');
        return {
          isCallback: true,
          session: null,
          user: null,
          error: new Error(exchangeError.message || 'Failed to complete Google authentication code exchange.'),
        };
      }

      if (data?.session) {
        window.history.replaceState(null, '', '/');
        return { isCallback: true, session: data.session, user: data.user || data.session.user, error: null };
      }
    }

    // 3. Handle Implicit flow token hash
    const refreshToken = hashParams.get('refresh_token');
    if (accessToken && refreshToken) {
      const { data, error: setSessionError } = await supabase.auth.setSession({
        access_token: accessToken,
        refresh_token: refreshToken,
      });
      if (setSessionError) {
        window.history.replaceState(null, '', '/');
        return { isCallback: true, session: null, user: null, error: setSessionError };
      }
      if (data?.session) {
        window.history.replaceState(null, '', '/');
        return { isCallback: true, session: data.session, user: data.user || data.session.user, error: null };
      }
    }

    // 4. Fallback check for session
    const finalSession = await getSupabaseSession();
    window.history.replaceState(null, '', '/');
    if (finalSession) {
      return { isCallback: true, session: finalSession, user: finalSession.user, error: null };
    }

    return {
      isCallback: true,
      session: null,
      user: null,
      error: new Error('Unable to establish authentication session from OAuth redirect. Please try again.'),
    };
  } catch (err: any) {
    window.history.replaceState(null, '', '/');
    return {
      isCallback: true,
      session: null,
      user: null,
      error: err instanceof Error ? err : new Error('Authentication process failed. Please try again.'),
    };
  }
}

/**
 * Signs out current Supabase user session.
 */
export async function signOutUser(): Promise<{ error: Error | null }> {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem('notibook_demo_auth');
    }
  } catch {}

  if (!isSupabaseConfigured) {
    return { error: null };
  }

  try {
    const { error } = await supabase.auth.signOut();
    return { error: error || null };
  } catch (err: any) {
    return {
      error: err instanceof Error ? err : new Error('Failed to sign out.'),
    };
  }
}

/**
 * Retrieves the current session if one exists.
 */
export async function getSupabaseSession(): Promise<Session | null> {
  if (!isSupabaseConfigured) return null;
  try {
    const { data } = await supabase.auth.getSession();
    return data.session;
  } catch {
    return null;
  }
}

/**
 * Listens for auth state changes (SIGNED_IN, SIGNED_OUT, TOKEN_REFRESHED).
 */
export function subscribeToAuthChanges(callback: (session: Session | null, user: User | null) => void): () => void {
  if (!isSupabaseConfigured) return () => {};
  const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
    callback(session, session?.user ?? null);
  });
  return () => {
    subscription.unsubscribe();
  };
}
