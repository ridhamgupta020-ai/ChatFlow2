-- Migration 002: Idempotent Google OAuth -> Profile Sync & Hardened Row-Level Security
-- Compatible with Supabase PostgreSQL (auth.users -> public.users, public.user_profiles, public.user_settings)

-- Ensure auth_provider allows 'google' / 'supabase' and email matching is fast
CREATE INDEX IF NOT EXISTS idx_users_lower_email ON public.users (LOWER(email)) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_lower_username ON public.users (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_user_profiles_lower_display ON public.user_profiles (LOWER(display_name));

-- Helper: generate a unique sanitized username from email / metadata
CREATE OR REPLACE FUNCTION public.generate_unique_chatflow_username(raw_base TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  cleaned TEXT;
  candidate TEXT;
  suffix TEXT;
  attempt INT := 0;
BEGIN
  cleaned := LOWER(REGEXP_REPLACE(COALESCE(raw_base, ''), '[^a-zA-Z0-9_]', '_', 'g'));
  cleaned := REGEXP_REPLACE(cleaned, '_+', '_', 'g');
  cleaned := TRIM(BOTH '_' FROM cleaned);

  IF LENGTH(cleaned) < 3 THEN
    cleaned := LEFT('user_' || COALESCE(NULLIF(cleaned, ''), 'cf'), 16);
  ELSE
    cleaned := LEFT(cleaned, 18);
  END IF;

  WHILE attempt < 15 LOOP
    suffix := LPAD((FLOOR(RANDOM() * 9000) + 100)::INT::TEXT, 3, '0');
    candidate := LEFT(cleaned || '_' || suffix, 24);
    IF NOT EXISTS (SELECT 1 FROM public.users WHERE LOWER(username) = LOWER(candidate)) THEN
      RETURN candidate;
    END IF;
    attempt := attempt + 1;
  END LOOP;

  RETURN 'user_' || LEFT(REPLACE(gen_random_uuid()::TEXT, '-', ''), 14);
END;
$$;

-- Trigger function: idempotently create/sync profile when a user authenticates via Supabase Google OAuth
CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  raw_name TEXT;
  raw_avatar TEXT;
  email_prefix TEXT;
  chosen_username TEXT;
  target_user_id UUID;
BEGIN
  email_prefix := SPLIT_PART(COALESCE(NEW.email, ''), '@', 1);
  raw_name := COALESCE(
    NULLIF(TRIM(NEW.raw_user_meta_data->>'full_name'), ''),
    NULLIF(TRIM(NEW.raw_user_meta_data->>'name'), ''),
    NULLIF(TRIM(email_prefix), ''),
    'ChatFlow User'
  );
  raw_avatar := COALESCE(
    NULLIF(TRIM(NEW.raw_user_meta_data->>'avatar_url'), ''),
    NULLIF(TRIM(NEW.raw_user_meta_data->>'picture'), '')
  );

  SELECT id INTO target_user_id
  FROM public.users
  WHERE external_auth_id = NEW.id::TEXT
     OR (NEW.email IS NOT NULL AND LOWER(email) = LOWER(NEW.email))
  LIMIT 1;

  IF target_user_id IS NULL THEN
    target_user_id := NEW.id;
    chosen_username := public.generate_unique_chatflow_username(
      COALESCE(NULLIF(TRIM(NEW.raw_user_meta_data->>'preferred_username'), ''), email_prefix, 'user')
    );

    INSERT INTO public.users (
      id, auth_provider, external_auth_id, email, username, role, created_at, updated_at
    )
    VALUES (
      target_user_id,
      CASE WHEN COALESCE(NEW.raw_app_meta_data->>'provider', '') = 'google' THEN 'google' ELSE 'supabase' END,
      NEW.id::TEXT,
      LOWER(NEW.email),
      chosen_username,
      'user',
      NOW(),
      NOW()
    )
    ON CONFLICT (id) DO UPDATE SET
      external_auth_id = COALESCE(public.users.external_auth_id, EXCLUDED.external_auth_id),
      email = COALESCE(public.users.email, EXCLUDED.email),
      updated_at = NOW();
  ELSE
    UPDATE public.users
    SET external_auth_id = COALESCE(external_auth_id, NEW.id::TEXT),
        email = COALESCE(email, LOWER(NEW.email)),
        updated_at = NOW()
    WHERE id = target_user_id;
  END IF;

  INSERT INTO public.user_profiles (user_id, display_name, avatar_url, is_online, last_seen_at, updated_at)
  VALUES (target_user_id, raw_name, raw_avatar, TRUE, NOW(), NOW())
  ON CONFLICT (user_id) DO UPDATE SET
    display_name = COALESCE(NULLIF(public.user_profiles.display_name, ''), EXCLUDED.display_name),
    avatar_url = COALESCE(public.user_profiles.avatar_url, EXCLUDED.avatar_url),
    updated_at = NOW();

  INSERT INTO public.user_settings (user_id, updated_at)
  VALUES (target_user_id, NOW())
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created_or_updated ON auth.users;
CREATE TRIGGER on_auth_user_created_or_updated
  AFTER INSERT OR UPDATE ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_auth_user();

-- Hardened RLS Policies (drop and recreate idempotently)
DROP POLICY IF EXISTS "Users read own record" ON public.users;
CREATE POLICY "Users read own record" ON public.users
  FOR SELECT USING (
    auth.uid() = id OR auth.uid()::TEXT = external_auth_id
  );

DROP POLICY IF EXISTS "Users update own username" ON public.users;
CREATE POLICY "Users update own username" ON public.users
  FOR UPDATE USING (
    auth.uid() = id OR auth.uid()::TEXT = external_auth_id
  )
  WITH CHECK (
    auth.uid() = id OR auth.uid()::TEXT = external_auth_id
  );

DROP POLICY IF EXISTS "Profiles readable by authenticated users" ON public.user_profiles;
CREATE POLICY "Profiles readable by authenticated users" ON public.user_profiles
  FOR SELECT USING (
    auth.role() = 'authenticated'
    AND NOT EXISTS (
      SELECT 1 FROM public.blocked_users b
      WHERE (b.blocker_id = auth.uid() AND b.blocked_id = user_id)
         OR (b.blocker_id = user_id AND b.blocked_id = auth.uid())
    )
  );

DROP POLICY IF EXISTS "Users insert own profile" ON public.user_profiles;
CREATE POLICY "Users insert own profile" ON public.user_profiles
  FOR INSERT WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users update own profile" ON public.user_profiles;
CREATE POLICY "Users update own profile" ON public.user_profiles
  FOR UPDATE USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Members create conversations" ON public.conversations;
CREATE POLICY "Members create conversations" ON public.conversations
  FOR INSERT WITH CHECK (auth.uid() = created_by);

DROP POLICY IF EXISTS "Members join or update own membership" ON public.conversation_members;
CREATE POLICY "Members join or update own membership" ON public.conversation_members
  FOR UPDATE USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Members update own messages" ON public.messages;
CREATE POLICY "Members update own messages" ON public.messages
  FOR UPDATE USING (
    auth.uid() = sender_id AND public.is_conversation_member(conversation_id, auth.uid())
  )
  WITH CHECK (
    auth.uid() = sender_id AND public.is_conversation_member(conversation_id, auth.uid())
  );
