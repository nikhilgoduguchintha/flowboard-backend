import { Router } from "express";
import type { Request, Response } from "express";
import { supabase, createEphemeralAuthClient } from "../lib/supabase";
import { loginLimiter, signupLimiter } from "../middleware/rateLimiter";

const router = Router();

// The site the confirmation link should return to: the one the signup came
// from when it is an allowed frontend (FRONTEND_URL may list several),
// otherwise the first one listed
function frontendOrigin(req: Request): string {
  const allowed = (process.env.FRONTEND_URL ?? "http://localhost:5173")
    .split(",")
    .map((url) => url.trim());
  const origin = req.headers.origin;
  return origin && allowed.includes(origin) ? origin : allowed[0];
}

// ─── Sign Up ──────────────────────────────────────────────────────────────────

router.post(
  "/signup",
  signupLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const { email, password, name, userHandle, isManager } = req.body as {
      email: string;
      password: string;
      name: string;
      userHandle: string;
      isManager?: boolean;
    };

    if (!email || !password || !name || !userHandle) {
      res.status(400).json({ error: "All fields are required" });
      return;
    }

    // Validate handle format
    const handleRegex = /^[a-z0-9_-]{3,20}$/;
    if (!handleRegex.test(userHandle)) {
      res.status(400).json({
        error:
          "Handle must be 3-20 characters — lowercase letters, numbers, hyphens, underscores only",
      });
      return;
    }

    // Check handle uniqueness
    const { data: existing } = await supabase
      .from("users")
      .select("id")
      .eq("user_handle", userHandle)
      .maybeSingle();

    if (existing) {
      res.status(400).json({ error: "User handle already taken" });
      return;
    }

    // Create the auth user unconfirmed: Supabase emails a confirmation link
    // and refuses password login until it is clicked. Marking the email as
    // confirmed here would let anyone claim an address they don't own.
    const authClient = createEphemeralAuthClient();
    const { data: auth, error: authError } = await authClient.auth.signUp({
      email,
      password,
      options: { emailRedirectTo: `${frontendOrigin(req)}/auth/callback` },
    });

    if (authError || !auth.user) {
      res
        .status(400)
        .json({ error: authError?.message ?? "Failed to create auth user" });
      return;
    }

    // Supabase answers a signup for an existing email with a stand-in user
    // that has no identities, and sends no email
    if (auth.user.identities?.length === 0) {
      const message = "An account with this email already exists";
      res.status(400).json({ error: message, fields: { email: message } });
      return;
    }

    // Create profile in users table
    const { data: user, error: profileError } = await supabase
      .from("users")
      .insert({
        id: auth.user.id,
        email,
        name,
        user_handle: userHandle,
        avatar_seed: userHandle,
        is_manager: isManager ?? false,
      })
      .select()
      .single();

    if (profileError) {
      // Rollback auth user if profile creation fails
      await supabase.auth.admin.deleteUser(auth.user.id);
      res.status(400).json({ error: profileError.message });
      return;
    }

    res.status(201).json({ user, confirmEmail: true });
  }
);

// ─── Login ────────────────────────────────────────────────────────────────────

router.post(
  "/login",
  loginLimiter,
  async (req: Request, res: Response): Promise<void> => {
    const { email, password } = req.body as { email: string; password: string };

    if (!email || !password) {
      res.status(400).json({ error: "Email and password are required" });
      return;
    }

    // Use a per-request client — signing in on the shared service-role client
    // would make it send this user's token on every later backend query.
    const authClient = createEphemeralAuthClient();
    const { data, error } = await authClient.auth.signInWithPassword({
      email,
      password,
    });

    if (error?.code === "email_not_confirmed") {
      const message = "Confirm your email first. The link is in your inbox.";
      res.status(400).json({ error: message, fields: { email: message } });
      return;
    }

    if (error || !data.session) {
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }

    res.json({
      session: data.session,
      user: data.user,
    });
  }
);

// ─── Complete Profile (Google OAuth onboarding) ───────────────────────────────
//
// Called after a Google OAuth signup to collect the fields Supabase can't
// provide: the user's chosen handle and their role (manager vs member).
// We intentionally skip the `authenticate` middleware here — that middleware
// auto-creates a profile from the email prefix, which would bypass the user's
// choice. Instead we verify the JWT manually and create the profile ourselves.

router.post(
  "/complete-profile",
  signupLimiter,
  async (req: Request, res: Response): Promise<void> => {
    // Verify JWT manually (same pattern as /logout)
    const token = req.headers.authorization?.split("Bearer ")[1];
    if (!token) {
      res.status(401).json({ error: "No token provided" });
      return;
    }

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);

    if (authError || !user) {
      res.status(401).json({ error: "Invalid or expired token" });
      return;
    }

    const { userHandle, isManager } = req.body as {
      userHandle: string;
      isManager?: boolean;
    };

    if (!userHandle) {
      res.status(400).json({ error: "Username is required" });
      return;
    }

    // Validate handle format
    const handleRegex = /^[a-z0-9_-]{3,20}$/;
    if (!handleRegex.test(userHandle)) {
      res.status(400).json({
        error:
          "Handle must be 3-20 characters — lowercase letters, numbers, hyphens, underscores only",
      });
      return;
    }

    // Idempotent — if profile already exists, return it
    const { data: existingProfile } = await supabase
      .from("users")
      .select("*")
      .eq("id", user.id)
      .maybeSingle();

    if (existingProfile) {
      res.status(200).json({ user: existingProfile });
      return;
    }

    // Check handle uniqueness
    const { data: handleTaken } = await supabase
      .from("users")
      .select("id")
      .eq("user_handle", userHandle)
      .maybeSingle();

    if (handleTaken) {
      res.status(400).json({ error: "Username is already taken" });
      return;
    }

    // Pull identity from Google OAuth metadata
    const email = user.email ?? "";
    const name =
      user.user_metadata?.full_name ??
      user.user_metadata?.name ??
      email.split("@")[0];
    const avatarSeed = user.user_metadata?.avatar_url ?? email;

    // Create the profile row
    const { data: profile, error: profileError } = await supabase
      .from("users")
      .insert({
        id: user.id,
        email,
        name,
        user_handle: userHandle,
        avatar_seed: avatarSeed,
        is_manager: isManager ?? false,
      })
      .select()
      .single();

    if (profileError) {
      res.status(500).json({ error: profileError.message });
      return;
    }

    res.status(201).json({ user: profile });
  }
);

// ─── Logout ───────────────────────────────────────────────────────────────────

router.post("/logout", async (req: Request, res: Response): Promise<void> => {
  const token = req.headers.authorization?.split("Bearer ")[1];

  if (token) {
    // "local" ends only this device's session; the default "global" would
    // log the user out everywhere
    await supabase.auth.admin.signOut(token, "local");
  }

  res.json({ message: "Logged out successfully" });
});

export default router;
