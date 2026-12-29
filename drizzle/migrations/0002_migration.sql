-- Every signed-in account owns its own sessions; nobody sees anyone else's.
ALTER TABLE public.sessions ADD COLUMN user_id uuid DEFAULT auth.uid();
UPDATE public.sessions SET user_id = (SELECT id FROM auth.users WHERE email = 'jan.jaap@attraccess.org') WHERE user_id IS NULL;
ALTER TABLE public.sessions ALTER COLUMN user_id SET NOT NULL;
CREATE INDEX sessions_user_created_idx ON public.sessions (user_id, created_at DESC, id);

DROP POLICY "Owner only" ON public.sessions;
DROP POLICY "Owner only" ON public.media_files;
DROP POLICY "Owner only" ON public.transcript_segments;
DROP POLICY "Owner only" ON public.issues;
DROP POLICY "Owner only" ON public.issue_sightings;
DROP POLICY "Owner only" ON public.questions;
DROP POLICY "Owner only" ON public.markers;
DROP POLICY "Owner only" ON public.issue_exports;
DROP POLICY "Owner reads recordings" ON storage.objects;
DROP POLICY "Owner adds recordings" ON storage.objects;
DROP POLICY "Owner changes recordings" ON storage.objects;
DROP POLICY "Owner deletes recordings" ON storage.objects;

CREATE POLICY "Own sessions" ON public.sessions FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid())) WITH CHECK (user_id = (SELECT auth.uid()));
CREATE POLICY "In own sessions" ON public.media_files FOR ALL TO authenticated
  USING (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())))
  WITH CHECK (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())));
CREATE POLICY "In own sessions" ON public.transcript_segments FOR ALL TO authenticated
  USING (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())))
  WITH CHECK (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())));
CREATE POLICY "In own sessions" ON public.issues FOR ALL TO authenticated
  USING (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())))
  WITH CHECK (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())));
CREATE POLICY "In own sessions" ON public.issue_sightings FOR ALL TO authenticated
  USING (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())))
  WITH CHECK (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())));
CREATE POLICY "In own sessions" ON public.questions FOR ALL TO authenticated
  USING (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())))
  WITH CHECK (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())));
CREATE POLICY "In own sessions" ON public.markers FOR ALL TO authenticated
  USING (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())))
  WITH CHECK (session_id IN (SELECT id FROM public.sessions WHERE user_id = (SELECT auth.uid())));
CREATE POLICY "For own issues" ON public.issue_exports FOR ALL TO authenticated
  USING (issue_id IN (SELECT i.id FROM public.issues i JOIN public.sessions s ON s.id = i.session_id WHERE s.user_id = (SELECT auth.uid())))
  WITH CHECK (issue_id IN (SELECT i.id FROM public.issues i JOIN public.sessions s ON s.id = i.session_id WHERE s.user_id = (SELECT auth.uid())));

-- Files live in a folder named after their session.
CREATE POLICY "Read own recordings" ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'recordings' AND (storage.foldername(name))[1] IN (SELECT id::text FROM public.sessions WHERE user_id = (SELECT auth.uid())));
CREATE POLICY "Add own recordings" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'recordings' AND (storage.foldername(name))[1] IN (SELECT id::text FROM public.sessions WHERE user_id = (SELECT auth.uid())));
CREATE POLICY "Change own recordings" ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'recordings' AND (storage.foldername(name))[1] IN (SELECT id::text FROM public.sessions WHERE user_id = (SELECT auth.uid())))
  WITH CHECK (bucket_id = 'recordings' AND (storage.foldername(name))[1] IN (SELECT id::text FROM public.sessions WHERE user_id = (SELECT auth.uid())));
CREATE POLICY "Delete own recordings" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'recordings' AND (storage.foldername(name))[1] IN (SELECT id::text FROM public.sessions WHERE user_id = (SELECT auth.uid())));

DROP FUNCTION public.is_owner();
COMMENT ON TABLE public.app_owners IS 'DEPRECATED: access is no longer limited by email; sessions belong to their user_id.';