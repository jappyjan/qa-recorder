ALTER TABLE public.issues ADD COLUMN quote text NOT NULL DEFAULT '';
UPDATE public.issues i SET quote = t.text
FROM public.transcript_segments t
WHERE i.source = 'speech' AND t.session_id = i.session_id AND t.start_ms = i.at_ms;

CREATE TABLE public.issue_sightings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES public.issues(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('user','speech','picture')),
  at_ms integer NOT NULL,
  quote text NOT NULL DEFAULT '',
  note text NOT NULL DEFAULT '',
  region jsonb,
  screenshot_path text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX issue_sightings_session_idx ON public.issue_sightings (session_id, at_ms);
CREATE INDEX issue_sightings_issue_idx ON public.issue_sightings (issue_id);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.issue_sightings TO authenticated;
GRANT ALL ON public.issue_sightings TO service_role;
ALTER TABLE public.issue_sightings ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Owner only" ON public.issue_sightings FOR ALL TO authenticated USING ((SELECT public.is_owner())) WITH CHECK ((SELECT public.is_owner()));