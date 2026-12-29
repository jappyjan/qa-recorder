CREATE TABLE public.tracker_connections (
  user_id uuid NOT NULL DEFAULT auth.uid(),
  target text NOT NULL CHECK (target IN ('github','linear')),
  encrypted_key text NOT NULL,
  account text NOT NULL,
  default_destination text,
  default_destination_label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, target)
);
COMMENT ON COLUMN public.tracker_connections.encrypted_key IS 'AES-256-GCM, readable only with the server''s APP_ENCRYPTION_KEY.';
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tracker_connections TO authenticated;
GRANT ALL ON public.tracker_connections TO service_role;
ALTER TABLE public.tracker_connections ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Own connections" ON public.tracker_connections FOR ALL TO authenticated
  USING (user_id = (SELECT auth.uid())) WITH CHECK (user_id = (SELECT auth.uid()));
CREATE TRIGGER tracker_connections_touch BEFORE UPDATE ON public.tracker_connections FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();