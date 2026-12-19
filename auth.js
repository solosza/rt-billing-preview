// Sign-in for RT Billing Preview (backlog 488, story S1.2).
//
// createAuth(config) returns one small interface for both modes:
//   getUser()                    -> {email, name} or null (current session)
//   signIn(email, password)      -> {user, error}   error is a user-facing string or null
//   signOut()                    -> void
//
// mode "supabase": wraps supabase.auth from the vendored client (window.supabase, loaded by
// vendor/supabase-js/supabase.js). The session lives where supabase-js keeps it (localStorage).
// mode "mock": a local stub with the same shape as supabase.auth.signInWithPassword's result. It
// accepts only the account in vendor/mock-auth/test-account.json and keeps the session in
// localStorage under MOCK_SESSION_KEY. No network call leaves this site.

const MOCK_SESSION_KEY = "rt-preview-mock-session";
const MOCK_ACCOUNT_URL = new URL("vendor/mock-auth/test-account.json", document.baseURI).href;
const BAD_LOGIN = "The email or password is not right. Check them and try again.";

function displayName(email, name) {
  return name && String(name).trim() ? String(name).trim() : email;
}

function supabaseAuth(config) {
  if (!window.supabase || typeof window.supabase.createClient !== "function") {
    throw new Error("vendor/supabase-js/supabase.js did not load");
  }
  const client = window.supabase.createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY);
  const toUser = (u) => (u ? {
    email: u.email,
    name: displayName(u.email, u.user_metadata && (u.user_metadata.full_name || u.user_metadata.name)),
  } : null);
  return {
    mode: "supabase",
    async getUser() {
      const { data } = await client.auth.getSession();
      return toUser(data && data.session ? data.session.user : null);
    },
    async signIn(email, password) {
      const { data, error } = await client.auth.signInWithPassword({ email, password });
      if (error) {
        return { user: null, error: BAD_LOGIN };
      }
      return { user: toUser(data.user), error: null };
    },
    async signOut() {
      await client.auth.signOut();
    },
  };
}

function mockAuth() {
  let accountPromise = null;
  const account = () => {
    if (!accountPromise) {
      accountPromise = fetch(MOCK_ACCOUNT_URL).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    }
    return accountPromise;
  };
  return {
    mode: "mock",
    async testAccount() {
      const acct = await account();
      return acct ? { email: acct.email, password: acct.password } : null;
    },
    async getUser() {
      const raw = window.localStorage.getItem(MOCK_SESSION_KEY);
      if (!raw) {
        return null;
      }
      try {
        const s = JSON.parse(raw);
        return s && s.email ? { email: s.email, name: displayName(s.email, s.name) } : null;
      } catch (_) {
        window.localStorage.removeItem(MOCK_SESSION_KEY);
        return null;
      }
    },
    async signIn(email, password) {
      const acct = await account();
      if (!acct) {
        return { user: null, error: "Sign-in is not set up on this copy of the page (no mock test account)." };
      }
      const same = String(email).trim().toLowerCase() === String(acct.email).toLowerCase();
      if (!same || password !== acct.password) {
        return { user: null, error: BAD_LOGIN };
      }
      const user = { email: acct.email, name: displayName(acct.email, acct.display_name) };
      window.localStorage.setItem(MOCK_SESSION_KEY, JSON.stringify(user));
      return { user, error: null };
    },
    async signOut() {
      window.localStorage.removeItem(MOCK_SESSION_KEY);
    },
  };
}

export function createAuth(config) {
  const cfg = config || {};
  return cfg.mode === "supabase" ? supabaseAuth(cfg) : mockAuth();
}
