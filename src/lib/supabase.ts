import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.SUPABASE_URL!;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

if (!supabaseUrl || !supabaseKey) {
  throw new Error("Missing Supabase environment variables");
}

// Server-side clients must never hold a user session: supabase-js sends the
// session's access token instead of the service-role key once one is stored.
const serverAuthOptions = {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
};

// Shared service-role client. NEVER call signIn*/setSession on it.
export const supabase = createClient(supabaseUrl, supabaseKey, serverAuthOptions);

// Throwaway client for flows that create a user session (password login).
// The session lives only on this instance and is discarded after the request,
// so it can't leak into the shared client above.
export function createEphemeralAuthClient() {
  return createClient(supabaseUrl, supabaseKey, serverAuthOptions);
}
