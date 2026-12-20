// RT Billing Preview settings (backlog 488, story S1.2). Edit this file, not app.js.
//
// mode "mock"     : sign-in uses the local auth stub in auth.js; the only account it accepts is
//                   vendor/mock-auth/test-account.json (copied from tests/fixtures/ by tools/build_site.py).
//                   Nothing is sent anywhere.
// mode "supabase" : sign-in uses the vendored Supabase Auth client (vendor/supabase-js/supabase.js)
//                   against SUPABASE_URL with SUPABASE_ANON_KEY. The project does not exist yet; the
//                   owner creates it and fills in the two values below (488 morning gate).
window.RT_PREVIEW_CONFIG = {
  mode: "mock",
  // Billing holds (488): null = the engine's setting (rules/billing_holds.yaml: 94640 paused by corporate).
  // To bill 94640 again before the engine is updated, set holds: {} (no holds).
  holds: null,
  SUPABASE_URL: "https://YOUR-PROJECT-REF.supabase.co",
  SUPABASE_ANON_KEY: "YOUR-SUPABASE-ANON-KEY",
};
