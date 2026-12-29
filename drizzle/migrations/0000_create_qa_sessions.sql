CREATE TABLE public.app_owners (
  email text PRIMARY KEY
);
GRANT ALL ON public.app_owners TO service_role;
ALTER TABLE public.app_owners ENABLE ROW LEVEL SECURITY;
INSERT INTO public.app_owners (email) VALUES ('mail@janjaap.de');

CREATE FUNCTION public.is_owner() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM auth.users u
    JOIN public.app_owners o ON lower(o.email) = lower(u.email)
    WHERE u.id = (SELECT auth.uid()) AND u.email_confirmed_at IS NOT NULL
  );
$$;
REVOKE EXECUTE ON FUNCTION public.is_owner() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.is_owner() TO authenticated, service_role;

CREATE FUNCTION public.touch_updated_at() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END;
$$;

CREATE TABLE public.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  brief text NOT NULL DEFAULT '',
  language text NOT NULL DEFAULT 'en',
  status text NOT NULL DEFAULT 'recording' CHECK (status IN ('recording','processing','ready')),
  surface text,
  duration_ms integer NOT NULL DEFAULT 0,
  summary text,
  ai_checks integer NOT NULL DEFAULT 0,
  ai_input_tokens bigint NOT NULL DEFAULT 0,
  ai_output_tokens bigint NOT NULL DEFAULT 0,
  ai_speech_ms bigint NOT NULL DEFAULT 0,
  ai_cost_usd numeric(12,6) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_created_at_idx ON public.sessions (created_at DESC, id);

CREATE TABLE public.media_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  track text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('video','audio')),
  label text NOT NULL,
  path text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL,
  duration_ms integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, track)
);

CREATE TABLE public.transcript_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  start_ms integer NOT NULL,
  end_ms integer NOT NULL,
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transcript_segments_session_idx ON public.transcript_segments (session_id, start_ms);

CREATE TABLE public.issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  steps text NOT NULL DEFAULT '',
  expected text NOT NULL DEFAULT '',
  actual text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  type text NOT NULL DEFAULT 'other' CHECK (type IN ('visual','functional','content','performance','sound','frustration','suggestion','other')),
  severity text NOT NULL DEFAULT 'medium' CHECK (severity IN ('critical','high','medium','low')),
  source text NOT NULL DEFAULT 'user' CHECK (source IN ('user','speech','picture')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','dismissed','merged')),
  merged_into uuid REFERENCES public.issues(id) ON DELETE SET NULL,
  confidence real,
  at_ms integer NOT NULL DEFAULT 0,
  region jsonb,
  screenshot_path text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX issues_session_idx ON public.issues (session_id, at_ms);
CREATE INDEX issues_merged_into_idx ON public.issues (merged_into);

CREATE TABLE public.questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  question text NOT NULL,
  candidate jsonb NOT NULL,
  at_ms integer NOT NULL DEFAULT 0,
  region jsonb,
  screenshot_path text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','skipped','yes','no')),
  answer text NOT NULL DEFAULT '',
  issue_id uuid REFERENCES public.issues(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX questions_session_idx ON public.questions (session_id, at_ms);
CREATE INDEX questions_issue_idx ON public.questions (issue_id);

CREATE TABLE public.markers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  at_ms integer NOT NULL,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX markers_session_idx ON public.markers (session_id, at_ms);

CREATE TABLE public.issue_exports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid NOT NULL REFERENCES public.issues(id) ON DELETE CASCADE,
  target text NOT NULL CHECK (target IN ('github','linear')),
  destination text NOT NULL,
  destination_label text NOT NULL,
  status text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending','sent','failed')),
  external_ref text,
  url text,
  error text,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issue_id, target)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.sessions, public.media_files, public.transcript_segments, public.issues, public.questions, public.markers, public.issue_exports TO authenticated;
GRANT ALL ON public.sessions, public.media_files, public.transcript_segments, public.issues, public.questions, public.markers, public.issue_exports TO service_role;

ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.media_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.transcript_segments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.issues ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.markers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.issue_exports ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Owner only" ON public.sessions FOR ALL TO authenticated USING ((SELECT public.is_owner())) WITH CHECK ((SELECT public.is_owner()));
CREATE POLICY "Owner only" ON public.media_files FOR ALL TO authenticated USING ((SELECT public.is_owner())) WITH CHECK ((SELECT public.is_owner()));
CREATE POLICY "Owner only" ON public.transcript_segments FOR ALL TO authenticated USING ((SELECT public.is_owner())) WITH CHECK ((SELECT public.is_owner()));
CREATE POLICY "Owner only" ON public.issues FOR ALL TO authenticated USING ((SELECT public.is_owner())) WITH CHECK ((SELECT public.is_owner()));
CREATE POLICY "Owner only" ON public.questions FOR ALL TO authenticated USING ((SELECT public.is_owner())) WITH CHECK ((SELECT public.is_owner()));
CREATE POLICY "Owner only" ON public.markers FOR ALL TO authenticated USING ((SELECT public.is_owner())) WITH CHECK ((SELECT public.is_owner()));
CREATE POLICY "Owner only" ON public.issue_exports FOR ALL TO authenticated USING ((SELECT public.is_owner())) WITH CHECK ((SELECT public.is_owner()));

CREATE TRIGGER sessions_touch BEFORE UPDATE ON public.sessions FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
CREATE TRIGGER issues_touch BEFORE UPDATE ON public.issues FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

CREATE FUNCTION public.add_session_usage(
  p_session_id uuid, p_checks integer, p_input bigint, p_output bigint, p_speech_ms bigint, p_cost numeric
) RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = public AS $$
  UPDATE public.sessions SET
    ai_checks = ai_checks + p_checks,
    ai_input_tokens = ai_input_tokens + p_input,
    ai_output_tokens = ai_output_tokens + p_output,
    ai_speech_ms = ai_speech_ms + p_speech_ms,
    ai_cost_usd = ai_cost_usd + p_cost
  WHERE id = p_session_id;
$$;
REVOKE EXECUTE ON FUNCTION public.add_session_usage(uuid, integer, bigint, bigint, bigint, numeric) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.add_session_usage(uuid, integer, bigint, bigint, bigint, numeric) TO authenticated, service_role;

CREATE POLICY "Owner reads recordings" ON storage.objects FOR SELECT TO authenticated USING (bucket_id = 'recordings' AND (SELECT public.is_owner()));
CREATE POLICY "Owner adds recordings" ON storage.objects FOR INSERT TO authenticated WITH CHECK (bucket_id = 'recordings' AND (SELECT public.is_owner()));
CREATE POLICY "Owner changes recordings" ON storage.objects FOR UPDATE TO authenticated USING (bucket_id = 'recordings' AND (SELECT public.is_owner())) WITH CHECK (bucket_id = 'recordings' AND (SELECT public.is_owner()));
CREATE POLICY "Owner deletes recordings" ON storage.objects FOR DELETE TO authenticated USING (bucket_id = 'recordings' AND (SELECT public.is_owner()));